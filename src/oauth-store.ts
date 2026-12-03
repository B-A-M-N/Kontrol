import { randomUUID } from "node:crypto";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/server";
import { InvalidRequestError } from "@modelcontextprotocol/server-legacy/auth";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/server-legacy/auth";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import type { StateOwnershipContext } from "./state-directory.js";

/**
 * P1 #6: dynamic client registrations older than this (and with no live
 * tokens) are compacted by the periodic maintenance sweep.
 */
export const CLIENT_RETENTION_SECONDS = 30 * 24 * 60 * 60;
/**
 * P1 (audit): hard ceiling on dynamic client registrations. The store never
 * holds more than this many clients: registrations in active token use always
 * count first, and new registrations beyond the remaining headroom are
 * rejected (existing clients keep working). A short unused-grace sweep before
 * every registration reclaims abandoned entries under sustained pressure.
 */
export const MAX_OAUTH_CLIENTS = 200;
/** Unused dynamic registrations younger than this are not yet compacted by
 * the pre-registration sweep (protects a client mid-authorization). */
export const DCR_UNUSED_GRACE_SECONDS = 24 * 60 * 60;

export interface PersistedAccessTokenRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  resource?: string;
}

export interface PersistedRefreshTokenRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  resource?: string;
}

export interface PersistedTokenPair {
  accessTokenHash: string;
  accessToken: PersistedAccessTokenRecord;
  refreshTokenHash: string;
  refreshToken: PersistedRefreshTokenRecord;
}

function redirectHostAllowed(redirectUri: string, allowedHosts: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return false;
  }

  // P1 #6: HTTPS for non-loopback destinations; HTTP only on loopback.
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  const isLoopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname);
  if (parsed.protocol === "http:" && !isLoopback) return false;

  // Credentials or fragments in a redirect URI are injection surface.
  if (parsed.username || parsed.password || parsed.hash) return false;

  // Normalize consistently: strip fragment, default ports, trailing slash.
  if (parsed.port === "80" && parsed.protocol === "http:") parsed.port = "";
  if (parsed.port === "443" && parsed.protocol === "https:") parsed.port = "";

  return isLoopback || allowedHosts.includes(parsed.hostname);
}

export class SqliteOAuthStore {
  private readonly database: DatabaseHandle;

  constructor(stateDir: string, stateAccess?: StateOwnershipContext) {
    this.database = openDatabase(stateDir, stateAccess ? { stateAccess } : {});
    this.deleteExpiredTokens(Math.floor(Date.now() / 1000));
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const row = this.database.sqlite
      .prepare("select client_json from oauth_clients where client_id = ?")
      .get(clientId) as { client_json: string } | undefined;

    return row ? (JSON.parse(row.client_json) as OAuthClientInformationFull) : undefined;
  }

  /**
   * K-REV (B2): bounded probe for cross-process revocation reconciliation.
   * Returns the live registered client ids — a caller caches the previous
   * set and diffs; removed ids are externally committed revocations. Bounded
   * by the DCR ceiling on row count; one indexed scan.
   */
  listClientIds(): string[] {
    const rows = this.database.sqlite
      .prepare("select client_id from oauth_clients")
      .all() as { client_id: string }[];
    return rows.map((row) => row.client_id);
  }

  /**
   * K-REV-021: cross-process authority probe. Returns, per live client, the
   * set of access-token fingerprints and the current scope ceiling — the
   * canonical durable state a reconciler diffs against its last known
   * snapshot. Deleted tokens and narrowed ceilings are visible here; bounded
   * by the DCR ceiling (indexed lookups only).
   */
  listClientAuthorities(): { clientId: string; tokenHashes: string[]; scopes: string[] }[] {
    const clients = this.database.sqlite
      .prepare("select client_id, client_json from oauth_clients")
      .all() as { client_id: string; client_json: string }[];
    const tokens = this.database.sqlite
      .prepare("select token_hash, client_id from oauth_access_tokens")
      .all() as { token_hash: string; client_id: string }[];
    const tokensByClient = new Map<string, string[]>();
    for (const row of tokens) {
      const list = tokensByClient.get(row.client_id) ?? [];
      list.push(row.token_hash);
      tokensByClient.set(row.client_id, list);
    }
    return clients.map((client) => {
      let scopes: string[] = [];
      try {
        const info = JSON.parse(client.client_json) as { scope?: string };
        scopes = (info.scope ?? "").split(/\s+/).filter(Boolean);
      } catch {
        // Malformed client row: treat as no scopes.
      }
      return { clientId: client.client_id, tokenHashes: tokensByClient.get(client.client_id) ?? [], scopes };
    });
  }

  /**
   * Administratively update a registered client's durable scope ceiling in
   * `oauth_clients` without requiring a schema change (K-WAKE-MI-004).
   */
  updateClientScope(clientId: string, scope: string | undefined): OAuthClientInformationFull | undefined {
    const existing = this.getClient(clientId);
    if (!existing) return undefined;
    const updated: OAuthClientInformationFull = { ...existing };
    if (scope && scope.trim()) {
      updated.scope = scope.trim();
    } else {
      delete updated.scope;
    }
    this.database.sqlite
      .prepare("update oauth_clients set client_json = ? where client_id = ?")
      .run(JSON.stringify(updated), clientId);
    return updated;
  }

  /**
   * Atomically revoke an OAuth client and all of its issued access and refresh
   * tokens in one SQLite transaction (K-WAKE-MI-004).
   */
  revokeClient(clientId: string): boolean {
    const revoke = this.database.sqlite.transaction(() => {
      this.database.sqlite.prepare("delete from oauth_access_tokens where client_id = ?").run(clientId);
      this.database.sqlite.prepare("delete from oauth_refresh_tokens where client_id = ?").run(clientId);
      const res = this.database.sqlite.prepare("delete from oauth_clients where client_id = ?").run(clientId);
      return res.changes > 0;
    });
    return revoke.immediate();
  }

  registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
    allowedRedirectHosts: string[],
  ): OAuthClientInformationFull {
    if (!client.redirect_uris.every((uri) => redirectHostAllowed(String(uri), allowedRedirectHosts))) {
      throw new InvalidRequestError("Client redirect_uri is not allowed for this Kontrol server");
    }

    // P1 (audit): the MCP SDK's per-IP DCR rate limit does not provide a
    // durable storage invariant against distributed or long-running abuse —
    // unused registrations otherwise survive CLIENT_RETENTION_SECONDS and
    // SQLite growth stays purely time-based. Before every registration:
    // first compact unused clients past a short grace, then enforce a hard
    // ceiling. Sustained pressure above the ceiling rejects NEW registrations
    // (existing clients keep working) instead of letting the store grow.
    const now = Math.floor(Date.now() / 1000);
    this.database.sqlite.prepare(`
      delete from oauth_clients
       where issued_at < ?
         and client_id not in (select distinct client_id from oauth_access_tokens)
         and client_id not in (select distinct client_id from oauth_refresh_tokens)
    `).run(now - DCR_UNUSED_GRACE_SECONDS);

    const total = this.database.sqlite.prepare("select count(*) as count from oauth_clients").get() as { count: number };
    if (Number(total.count) >= MAX_OAUTH_CLIENTS) {
      throw new InvalidRequestError(
        `OAuth client registration limit reached (${MAX_OAUTH_CLIENTS}); existing clients keep working. Contact the operator.`,
      );
    }

    const registered: OAuthClientInformationFull = {
      ...client,
      client_id: `kontrol-${randomUUID()}`,
      client_id_issued_at: now,
      token_endpoint_auth_method: client.token_endpoint_auth_method ?? "none",
      grant_types: client.grant_types ?? ["authorization_code", "refresh_token"],
      response_types: client.response_types ?? ["code"],
    };

    this.database.sqlite
      .prepare("insert into oauth_clients (client_id, client_json, issued_at) values (?, ?, ?)")
      .run(registered.client_id, JSON.stringify(registered), now);

    return registered;
  }

  saveAccessToken(tokenHash: string, record: PersistedAccessTokenRecord): void {
    this.database.sqlite
      .prepare(
        `insert into oauth_access_tokens (token_hash, client_id, scopes_json, expires_at, resource)
         values (?, ?, ?, ?, ?)
         on conflict(token_hash) do update set
           client_id = excluded.client_id,
           scopes_json = excluded.scopes_json,
           expires_at = excluded.expires_at,
           resource = excluded.resource`,
      )
      .run(
        tokenHash,
        record.clientId,
        JSON.stringify(record.scopes),
        record.expiresAt,
        record.resource ?? null,
      );
  }

  getAccessToken(tokenHash: string): PersistedAccessTokenRecord | undefined {
    const row = this.database.sqlite
      .prepare(
        "select client_id, scopes_json, expires_at, resource from oauth_access_tokens where token_hash = ?",
      )
      .get(tokenHash) as
      | {
          client_id: string;
          scopes_json: string;
          expires_at: number;
          resource: string | null;
        }
      | undefined;

    return row ? rowToAccessTokenRecord(row) : undefined;
  }

  deleteAccessToken(tokenHash: string): void {
    this.database.sqlite.prepare("delete from oauth_access_tokens where token_hash = ?").run(tokenHash);
  }

  saveRefreshToken(tokenHash: string, record: PersistedRefreshTokenRecord): void {
    this.database.sqlite
      .prepare(
        `insert into oauth_refresh_tokens (token_hash, client_id, scopes_json, expires_at, resource)
         values (?, ?, ?, ?, ?)
         on conflict(token_hash) do update set
           client_id = excluded.client_id,
           scopes_json = excluded.scopes_json,
           expires_at = excluded.expires_at,
           resource = excluded.resource`,
      )
      .run(
        tokenHash,
        record.clientId,
        JSON.stringify(record.scopes),
        record.expiresAt,
        record.resource ?? null,
      );
  }

  saveTokenPair(pair: PersistedTokenPair, consumedRefreshTokenHash?: string): boolean {
    const save = this.database.sqlite.transaction(() => {
      if (consumedRefreshTokenHash) {
        const result = this.database.sqlite
          .prepare("delete from oauth_refresh_tokens where token_hash = ?")
          .run(consumedRefreshTokenHash);
        if (result.changes !== 1) return false;
      }

      this.saveAccessToken(pair.accessTokenHash, pair.accessToken);
      this.saveRefreshToken(pair.refreshTokenHash, pair.refreshToken);
      return true;
    });

    return save.immediate();
  }

  getRefreshToken(tokenHash: string): PersistedRefreshTokenRecord | undefined {
    const row = this.database.sqlite
      .prepare(
        "select client_id, scopes_json, expires_at, resource from oauth_refresh_tokens where token_hash = ?",
      )
      .get(tokenHash) as
      | {
          client_id: string;
          scopes_json: string;
          expires_at: number;
          resource: string | null;
        }
      | undefined;

    return row ? rowToRefreshTokenRecord(row) : undefined;
  }

  deleteRefreshToken(tokenHash: string): void {
    this.database.sqlite.prepare("delete from oauth_refresh_tokens where token_hash = ?").run(tokenHash);
  }

  close(): void {
    this.database.close();
  }

  deleteExpiredTokens(nowSeconds: number): { clientId: string; tokenHash: string }[] {
    // K-REV: return the expired ACCESS token identities so the provider can
    // notify active-session invalidation (termination without a new client
    // request). Refresh tokens expire silently — they never carry an active
    // surface.
    const expired = this.database.sqlite
      .prepare("select token_hash, client_id from oauth_access_tokens where expires_at < ?")
      .all(nowSeconds) as { token_hash: string; client_id: string }[];
    this.database.sqlite.prepare("delete from oauth_access_tokens where expires_at < ?").run(nowSeconds);
    this.database.sqlite.prepare("delete from oauth_refresh_tokens where expires_at < ?").run(nowSeconds);
    // P1 #6: bound dynamic client registrations — clients that have never
    // been used (no tokens) and were issued long ago are compacted.
    this.database.sqlite.prepare(`
      delete from oauth_clients
       where issued_at < ?
         and client_id not in (select distinct client_id from oauth_access_tokens)
         and client_id not in (select distinct client_id from oauth_refresh_tokens)
    `).run(nowSeconds - CLIENT_RETENTION_SECONDS);
    return expired.map((row) => ({ clientId: row.client_id, tokenHash: row.token_hash }));
  }
}

export class SqliteOAuthClientsStore implements OAuthRegisteredClientsStore {
  constructor(
    private readonly store: SqliteOAuthStore,
    private readonly allowedRedirectHosts: string[],
  ) {}

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    return this.store.getClient(clientId);
  }

  registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
  ): OAuthClientInformationFull {
    return this.store.registerClient(client, this.allowedRedirectHosts);
  }
}

function rowToAccessTokenRecord(row: {
  client_id: string;
  scopes_json: string;
  expires_at: number;
  resource: string | null;
}): PersistedAccessTokenRecord {
  return {
    clientId: row.client_id,
    scopes: JSON.parse(row.scopes_json) as string[],
    expiresAt: row.expires_at,
    resource: row.resource ?? undefined,
  };
}

function rowToRefreshTokenRecord(row: {
  client_id: string;
  scopes_json: string;
  expires_at: number;
  resource: string | null;
}): PersistedRefreshTokenRecord {
  return {
    clientId: row.client_id,
    scopes: JSON.parse(row.scopes_json) as string[],
    expiresAt: row.expires_at,
    resource: row.resource ?? undefined,
  };
}
