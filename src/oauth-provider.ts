import { timingSafeEqual, randomBytes, randomUUID, createHash } from "node:crypto";
import type { Response } from "express";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/server";
import type { AuthInfo, OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/server";
import { AccessDeniedError, InvalidGrantError, InvalidRequestError, InvalidTokenError } from "@modelcontextprotocol/server-legacy/auth";
import type { OAuthRegisteredClientsStore, OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/server-legacy/auth";
import { SqliteOAuthClientsStore, SqliteOAuthStore } from "./oauth-store.js";
import type { OAuthAuthorityBus } from "./server/oauth-revocation-bus.js";
import type { StateOwnershipContext } from "./state-directory.js";

export interface OAuthConfig {
  ownerToken: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  scopes: string[];
  allowedRedirectHosts: string[];
  /**
   * K-REV (Batch A2): cadence for the access-token expiry scan that
   * terminates attached streams without a new client request.
   */
  expiryScanIntervalMs: number;
}

interface AuthorizationCodeRecord {
  clientId: string;
  params: AuthorizationParams;
  expiresAtMs: number;
}

const CODE_TTL_MS = 5 * 60 * 1000;

// P1 #6: brute-force and unbounded-state controls.
/** Failed owner-password authorizations allowed per key before 429s. */
export const AUTH_MAX_FAILURES = 5;
/** How long a failure window / lockout persists. */
export const AUTH_LOCKOUT_MS = 5 * 60 * 1000;
/** Global ceiling on authorization failures before locking everything down. */
export const AUTH_GLOBAL_MAX_FAILURES = 50;
/** Hard cap on outstanding authorization codes (abandoned-code flood). */
export const MAX_OUTSTANDING_CODES = 500;
/** Interval for the expired-token/code maintenance sweep. */
export const MAINTENANCE_INTERVAL_MS = 10 * 60 * 1000;

interface FailureTracker {
  count: number;
  firstFailureAtMs: number;
  lockedUntilMs: number;
}

/** Internal request marker used to isolate public-ingress password failures. */
export const OAUTH_FAILURE_DOMAIN = Symbol("kontrol.oauthFailureDomain");
type OAuthFailureDomain = "owner" | "public";
type OAuthRequest = import("express").Request & { [OAUTH_FAILURE_DOMAIN]?: OAuthFailureDomain };

function newFailureTracker(): FailureTracker {
  return { count: 0, firstFailureAtMs: 0, lockedUntilMs: 0 };
}

/** Advance a tracker's sliding window with one failure. The lockout decision
 * itself belongs to the caller (per-key and global thresholds differ). */
function advanceFailureWindow(t: FailureTracker, nowMs: number): void {
  if (t.count === 0 || nowMs - t.firstFailureAtMs > AUTH_LOCKOUT_MS) {
    t.firstFailureAtMs = nowMs;
    t.count = 1;
  } else {
    t.count++;
  }
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function safeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.byteLength !== right.byteLength) return false;
  return timingSafeEqual(left, right);
}

function htmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formHtml(params: {
  error?: string;
  clientName: string;
  scopes: string[];
  resource?: URL;
  fields: Record<string, string | undefined>;
}): string {
  const scopeText = params.scopes.length > 0 ? params.scopes.join(" ") : "kontrol";
  const resourceText = params.resource?.href ?? "Kontrol MCP endpoint";
  const error = params.error
    ? `<p class="error">${htmlEscape(params.error)}</p>`
    : "";
  const hiddenFields = Object.entries(params.fields)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `        <input type="hidden" name="${htmlEscape(name)}" value="${htmlEscape(value)}" />`)
    .join("\n");

  const scopeCheckboxes = (params.scopes.length > 0 ? params.scopes : ["kontrol"])
    .map(
      (scope) =>
        `          <label class="scope-option"><input type="checkbox" name="authorized_scopes" value="${htmlEscape(scope)}" checked /> <span>${htmlEscape(scope)}</span></label>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Connect Kontrol</title>
    <style>
      body { font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; background: #0f172a; color: #e2e8f0; }
      main { max-width: 440px; margin: 12vh auto; padding: 32px; background: #111827; border: 1px solid #334155; border-radius: 18px; box-shadow: 0 24px 80px rgba(0,0,0,.35); }
      h1 { margin: 0 0 12px; font-size: 28px; }
      p { line-height: 1.5; color: #cbd5e1; }
      dl { padding: 16px; background: #020617; border-radius: 12px; }
      dt { color: #94a3b8; font-size: 12px; text-transform: uppercase; letter-spacing: .06em; }
      dd { margin: 4px 0 12px; word-break: break-word; }
      label { display: block; margin: 18px 0 8px; font-weight: 600; }
      fieldset.scopes { margin: 16px 0 0; padding: 12px 14px; border-radius: 10px; border: 1px solid #334155; background: #020617; }
      fieldset.scopes legend { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: #94a3b8; padding: 0 6px; }
      label.scope-option { display: flex; align-items: center; gap: 10px; margin: 6px 0; font-weight: 500; cursor: pointer; }
      label.scope-option input[type="checkbox"] { width: auto; margin: 0; }
      input { box-sizing: border-box; width: 100%; padding: 12px 14px; border-radius: 10px; border: 1px solid #475569; background: #020617; color: #e2e8f0; font-size: 16px; }
      button { margin-top: 18px; width: 100%; border: 0; border-radius: 10px; padding: 12px 14px; font-weight: 700; color: #020617; background: #38bdf8; cursor: pointer; }
      .error { color: #fecaca; background: #7f1d1d; border-radius: 10px; padding: 10px 12px; }
      .warning { color: #fde68a; }
    </style>
  </head>
  <body>
    <main>
      <h1>Connect Kontrol</h1>
      <p class="warning">Only approve this if you are intentionally connecting your own ChatGPT or MCP client to this local machine.</p>
      ${error}
      <dl>
        <dt>Client</dt><dd>${htmlEscape(params.clientName)}</dd>
        <dt>Requested Scope</dt><dd>${htmlEscape(scopeText)}</dd>
        <dt>Resource</dt><dd>${htmlEscape(resourceText)}</dd>
      </dl>
      <form method="post">
${hiddenFields}
        <fieldset class="scopes">
          <legend>Authorized Scopes</legend>
${scopeCheckboxes}
        </fieldset>
        <label for="owner_token">Owner password</label>
        <input id="owner_token" name="owner_token" type="password" autocomplete="current-password" autofocus required />
        <button type="submit">Authorize Kontrol</button>
      </form>
    </main>
  </body>
</html>`;
}

function clientAllowedScopes(client: OAuthClientInformationFull, supported: string[]): {
  declared: boolean;
  allowed: string[];
  defaultScopes: string[];
} {
  const raw = typeof client.scope === "string" ? client.scope.trim() : "";
  if (!raw) {
    // Omitted registration scope metadata must NOT silently default to every
    // server-supported scope; default only to the primary scope unless the
    // client explicitly requests (and the owner explicitly approves) others.
    const primary = supported[0] ? [supported[0]] : [];
    return { declared: false, allowed: supported, defaultScopes: primary };
  }
  const declared = raw.split(/\s+/).filter(Boolean);
  const intersection = declared.filter((scope) => supported.includes(scope));
  return { declared: true, allowed: intersection, defaultScopes: intersection };
}

function requestedScopesAllowed(requested: string[], allowed: string[]): boolean {
  return requested.every((scope) => allowed.includes(scope));
}

export class SingleUserOAuthProvider implements OAuthServerProvider {
  // K-REV-035B: PKCE is enforced in OUR exchangeAuthorizationCode (timing-safe
  // S256(verifier) comparison against the recorded challenge). Setting the
  // SDK's documented skipLocalPkceValidation flag makes the SDK token handler
  // FORWARD the presented code_verifier instead of validating locally and
  // passing undefined — one strict server-side implementation decides.
  readonly skipLocalPkceValidation = true;
  readonly clientsStore: OAuthRegisteredClientsStore;
  private readonly codes = new Map<string, AuthorizationCodeRecord>();
  /** Failed authorizations keyed by listener domain + "clientId|sourceIp". */
  private readonly failures = new Map<string, FailureTracker>();
  private readonly globalFailures: Record<OAuthFailureDomain, FailureTracker> = {
    owner: newFailureTracker(),
    public: newFailureTracker(),
  };
  private maintenanceTimer?: NodeJS.Timeout;
  private expiryScanTimer?: NodeJS.Timeout;
  /** K-REV (B2): last observed live client-id set for revocation diffing. */

  private readonly oauthStore: SqliteOAuthStore;
  private readonly resourceServerUrl: URL;

  constructor(
    private readonly config: OAuthConfig,
    resourceServerUrl: URL,
    stateDir: string,
    stateAccess?: StateOwnershipContext,
    /** K-REV-013: instance-scoped authority-change publisher. */
    private readonly authorityBus?: OAuthAuthorityBus,
  ) {
    this.resourceServerUrl = resourceUrlFromServerUrl(resourceServerUrl);
    this.oauthStore = new SqliteOAuthStore(stateDir, stateAccess);
    this.clientsStore = new SqliteOAuthClientsStore(this.oauthStore, config.allowedRedirectHosts);
    // P1 #6: expired tokens/codes are compacted on a schedule, not just at
    // store-open time.
    this.maintenanceTimer = setInterval(() => {
      try {
        this.purgeExpiredCodes();
        this.purgeExpiredFailures();
        const expired = this.oauthStore.deleteExpiredTokens(Math.floor(Date.now() / 1000));
        this.publishExpiredTokens(expired);
      } catch {
        // Maintenance is best-effort; never crash the provider from a timer.
      }
    }, MAINTENANCE_INTERVAL_MS);
    this.maintenanceTimer.unref?.();
    // K-REV (Batch A2): dedicated expiry scan — token expiration must
    // terminate attached streams WITHOUT waiting for the 10-minute
    // maintenance sweep or a new client request. Bounded to a 30s scan
    // interval; the scan itself is a single indexed DELETE.
    this.expiryScanTimer = setInterval(() => {
      try {
        const expired = this.oauthStore.deleteExpiredTokens(Math.floor(Date.now() / 1000));
        this.publishExpiredTokens(expired);
        // K-REV (B2): bounded cross-process reconciliation — another Kontrol
        // process (or a direct DB administrator) may have revoked a client in
        // the shared SQLite store. Detect committed revocations through a
        // cheap monotonic probe: total client count + max issued_at. When the
        // probe changes, diff live client ids against a bounded cache of the
        // last known set and publish revocations for removed ids. Uses the
        // existing durable store; no parallel policy database.
        this.reconcileExternalRevocations();
      } catch {
        // Same best-effort contract as maintenance.
      }
    }, this.config.expiryScanIntervalMs);
    this.expiryScanTimer.unref?.();
  }

  /** True when the given key (or the global ceiling) is currently locked out. */
  isLockedOut(key: string, nowMs = Date.now(), domain: OAuthFailureDomain = "owner"): boolean {
    const global = this.globalFailures[domain];
    if (global.lockedUntilMs > nowMs) return true;
    const tracker = this.failures.get(`${domain}|${key}`);
    if (!tracker) return false;
    // Window expiry resets the count.
    if (nowMs - tracker.firstFailureAtMs > AUTH_LOCKOUT_MS) {
      this.failures.delete(`${domain}|${key}`);
      return false;
    }
    return tracker.lockedUntilMs > nowMs || tracker.count >= AUTH_MAX_FAILURES;
  }

  /** Failures observed globally since the last window reset (diagnostics and
   * tests: the global tracker is private by design). */
  get globalFailureCount(): number {
    return this.globalFailures.owner.count;
  }

  get publicGlobalFailureCount(): number {
    return this.globalFailures.public.count;
  }

  recordFailure(key: string, nowMs = Date.now(), domain: OAuthFailureDomain = "owner"): void {
    const scopedKey = `${domain}|${key}`;
    // Per-key tracker: locks at AUTH_MAX_FAILURES.
    let tracker = this.failures.get(scopedKey);
    if (!tracker) {
      tracker = newFailureTracker();
      this.failures.set(scopedKey, tracker);
    }
    advanceFailureWindow(tracker, nowMs);
    if (tracker.count >= AUTH_MAX_FAILURES) {
      tracker.lockedUntilMs = nowMs + AUTH_LOCKOUT_MS;
    }
    // Global tracker: independent window and its own threshold — the global
    // ceiling exists to stop distributed brute force, not to punish five
    // failures against one key (which the per-key tracker already locks).
    const global = this.globalFailures[domain];
    advanceFailureWindow(global, nowMs);
    if (global.count >= AUTH_GLOBAL_MAX_FAILURES) {
      global.lockedUntilMs = nowMs + AUTH_LOCKOUT_MS;
    }
  }

  clearFailures(key: string, domain: OAuthFailureDomain = "owner"): void {
    this.failures.delete(`${domain}|${key}`);
    const global = this.globalFailures[domain];
    global.count = 0;
    global.firstFailureAtMs = 0;
    global.lockedUntilMs = 0;
  }

  /** Seconds until the key may retry (for Retry-After), 0 if not locked. */
  retryAfterSeconds(key: string, nowMs = Date.now(), domain: OAuthFailureDomain = "owner"): number {
    const tracker = this.failures.get(`${domain}|${key}`);
    const until = Math.max(tracker?.lockedUntilMs ?? 0, this.globalFailures[domain].lockedUntilMs);
    return until > nowMs ? Math.ceil((until - nowMs) / 1000) : 0;
  }

  /** Remove listener-scoped failure keys that have aged out, including keys
   * an attacker never presents again after its initial burst. */
  purgeExpiredFailures(nowMs = Date.now()): number {
    let removed = 0;
    for (const [scopedKey, tracker] of this.failures) {
      if (nowMs - tracker.firstFailureAtMs > AUTH_LOCKOUT_MS) {
        this.failures.delete(scopedKey);
        removed++;
      }
    }
    return removed;
  }

  /** Remove expired codes; enforce the outstanding-code cap. */
  purgeExpiredCodes(nowMs = Date.now()): number {
    let removed = 0;
    for (const [code, record] of this.codes) {
      if (record.expiresAtMs < nowMs) {
        this.codes.delete(code);
        removed++;
      }
    }
    // Hard-cap: drop oldest beyond the limit.
    while (this.codes.size > MAX_OUTSTANDING_CODES) {
      const oldest = this.codes.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.codes.delete(oldest);
      removed++;
    }
    return removed;
  }

  outstandingCodeCount(): number {
    return this.codes.size;
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    if (!params.resource || !checkResourceAllowed({ requestedResource: params.resource, configuredResource: this.resourceServerUrl })) {
      throw new InvalidRequestError("Invalid or missing OAuth resource");
    }
    const clientPolicy = clientAllowedScopes(client, this.config.scopes);
    if (clientPolicy.allowed.length === 0) {
      throw new InvalidRequestError("Client has no authorized scopes on this server");
    }
    const effectiveScopes = params.scopes && params.scopes.length > 0 ? params.scopes : clientPolicy.defaultScopes;
    if (effectiveScopes.length === 0 || !requestedScopesAllowed(effectiveScopes, clientPolicy.allowed)) {
      throw new InvalidRequestError("Requested scope is not authorized for this client");
    }

    if (res.req.method !== "POST") {
      res.status(200).setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(
        formHtml({
          clientName: client.client_name ?? client.client_id,
          scopes: effectiveScopes,
          resource: params.resource,
          fields: authorizationFormFields(client, { ...params, scopes: effectiveScopes }),
        }),
      );
      return;
    }

    const providedToken = String(res.req.body?.owner_token ?? "");
    // P1 #6: brute-force controls keyed by client + source address with a
    // global fallback ceiling. Rejected attempts are counted, never logged
    // with the presented token.
    const domain = (res.req as OAuthRequest)[OAUTH_FAILURE_DOMAIN] ?? "owner";
    const failureKey = `${client.client_id}|${res.req.socket.remoteAddress ?? "unknown"}`;
    if (this.isLockedOut(failureKey, Date.now(), domain)) {
      const retryAfter = this.retryAfterSeconds(failureKey, Date.now(), domain);
      res.status(429).setHeader("Retry-After", String(retryAfter)).setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(
        formHtml({
          error: `Too many failed attempts. Try again in ${retryAfter} seconds.`,
          clientName: client.client_name ?? client.client_id,
          scopes: effectiveScopes,
          resource: params.resource,
          fields: authorizationFormFields(client, { ...params, scopes: effectiveScopes }),
        }),
      );
      return;
    }
    if (!safeEquals(providedToken, this.config.ownerToken)) {
      this.recordFailure(failureKey, Date.now(), domain);
      res.status(401).setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(
        formHtml({
          error: "The Owner password was not accepted.",
          clientName: client.client_name ?? client.client_id,
          scopes: effectiveScopes,
          resource: params.resource,
          fields: authorizationFormFields(client, { ...params, scopes: effectiveScopes }),
        }),
      );
      return;
    }
    this.clearFailures(failureKey, domain);

    // Owner may explicitly narrow the granted scopes during approval via
    // `authorized_scopes` (either space-delimited string or checkbox array);
    // granted scopes MUST be a non-empty subset of effectiveScopes (which is
    // already within clientPolicy.allowed).
    const rawOwnerScopesInput = res.req.body?.authorized_scopes;
    const ownerGrantedScopes = Array.isArray(rawOwnerScopesInput)
      ? rawOwnerScopesInput.flatMap((entry) => String(entry).trim().split(/\s+/).filter(Boolean))
      : typeof rawOwnerScopesInput === "string" && rawOwnerScopesInput.trim().length > 0
        ? rawOwnerScopesInput.trim().split(/\s+/).filter(Boolean)
        : effectiveScopes;
    if (ownerGrantedScopes.length === 0 || !requestedScopesAllowed(ownerGrantedScopes, effectiveScopes)) {
      throw new InvalidRequestError("Owner-authorized scopes must be a non-empty subset of requested scopes");
    }

    // Purge expired codes and enforce the outstanding-code cap before adding.
    this.purgeExpiredCodes();
    const code = `code-${randomUUID()}`;
    this.codes.set(code, {
      clientId: client.client_id,
      params: { ...params, scopes: ownerGrantedScopes },
      expiresAtMs: Date.now() + CODE_TTL_MS,
    });

    const redirectUrl = new URL(params.redirectUri);
    redirectUrl.searchParams.set("code", code);
    if (params.state !== undefined) redirectUrl.searchParams.set("state", params.state);
    res.redirect(302, redirectUrl.href);
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const record = this.validCodeRecord(client, authorizationCode);
    return record.params.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const record = this.validCodeRecord(client, authorizationCode);
    // K-REV-035B: RFC 7636 — an authorization code issued with a PKCE
    // challenge can only be exchanged with a verifier whose S256 transform
    // matches. A stolen code alone must never yield tokens.
    if (record.params.codeChallenge) {
      if (!codeVerifier) {
        throw new InvalidGrantError("PKCE code_verifier is required for this authorization code");
      }
      const derived = createHash("sha256").update(codeVerifier, "utf8").digest("base64url");
      const expected = Buffer.from(record.params.codeChallenge, "utf8");
      const presented = Buffer.from(derived, "utf8");
      if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) {
        throw new InvalidGrantError("PKCE code_verifier does not match the authorization challenge");
      }
    }
    if (redirectUri && redirectUri !== record.params.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    if (resource && !checkResourceAllowed({ requestedResource: resource, configuredResource: this.resourceServerUrl })) {
      throw new InvalidGrantError("Invalid resource");
    }

    this.codes.delete(authorizationCode);
    const liveClient = this.oauthStore.getClient(client.client_id);
    if (!liveClient) {
      throw new InvalidGrantError("OAuth client is revoked or unknown");
    }
    const clientPolicy = clientAllowedScopes(liveClient, this.config.scopes);
    const grantScopes = record.params.scopes && record.params.scopes.length > 0 ? record.params.scopes : clientPolicy.defaultScopes;
    if (grantScopes.length === 0 || !requestedScopesAllowed(grantScopes, clientPolicy.allowed)) {
      throw new InvalidGrantError("Authorized scope is no longer permitted for this client");
    }
    return this.issueTokens(client.client_id, grantScopes, record.params.resource);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const liveClient = this.oauthStore.getClient(client.client_id);
    if (!liveClient) {
      throw new InvalidGrantError("OAuth client is revoked or unknown");
    }
    const refreshTokenHash = hashToken(refreshToken);
    const record = this.oauthStore.getRefreshToken(refreshTokenHash);
    if (!record || record.clientId !== client.client_id || record.expiresAt < Math.floor(Date.now() / 1000)) {
      throw new InvalidGrantError("Invalid refresh token");
    }
    if (resource && !checkResourceAllowed({ requestedResource: resource, configuredResource: this.resourceServerUrl })) {
      throw new InvalidGrantError("Invalid resource");
    }

    const clientPolicy = clientAllowedScopes(liveClient, this.config.scopes);
    const requestedScopes = scopes ?? record.scopes;
    if (
      requestedScopes.length === 0
      || !requestedScopes.every((scope) => record.scopes.includes(scope))
      || !requestedScopesAllowed(requestedScopes, clientPolicy.allowed)
    ) {
      throw new AccessDeniedError("Refresh token cannot grant requested scopes under current client policy");
    }

    return this.issueTokens(
      client.client_id,
      requestedScopes,
      resource ?? (record.resource ? new URL(record.resource) : undefined),
      refreshTokenHash,
    );
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const record = this.oauthStore.getAccessToken(hashToken(token));
    if (!record || record.expiresAt < Math.floor(Date.now() / 1000)) {
      throw new InvalidTokenError("Invalid or expired access token");
    }
    const liveClient = this.oauthStore.getClient(record.clientId);
    if (!liveClient) {
      throw new InvalidTokenError("OAuth client has been revoked");
    }
    const clientPolicy = clientAllowedScopes(liveClient, this.config.scopes);
    if (record.scopes.length === 0 || !requestedScopesAllowed(record.scopes, clientPolicy.allowed)) {
      throw new InvalidTokenError("Access token scopes exceed current client policy");
    }

    return {
      token,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: record.expiresAt,
      resource: record.resource ? new URL(record.resource) : undefined,
    };
  }

  /**
   * Administratively narrow (or set) a registered client's durable scope ceiling.
   * Immediately fences existing access tokens and future refresh/code exchanges
   * whose scopes exceed the updated ceiling (K-WAKE-MI-004).
   */
  setClientScopeCeiling(clientId: string, scopes: string[]): OAuthClientInformationFull | undefined {
    const normalized = scopes.map((s) => s.trim()).filter(Boolean);
    const updated = this.oauthStore.updateClientScope(clientId, normalized.join(" "));
    if (updated) {
      // K-REV-002: a committed narrowing immediately fences sessions admitted
      // under the previous, wider ceiling.
      this.authorityBus?.publish({
        kind: "scope_ceiling_narrowed",
        clientIds: [clientId],
        narrowedScopes: normalized,
      });
    }
    return updated;
  }

  /**
   * Revoke an OAuth client, purging its pending authorization codes and all
   * persisted access and refresh tokens (K-WAKE-MI-004).
   */
  revokeClient(clientId: string): boolean {
    for (const [code, record] of this.codes) {
      if (record.clientId === clientId) {
        this.codes.delete(code);
      }
    }
    const revoked = this.oauthStore.revokeClient(clientId);
    if (revoked) {
      // K-REV-002: committed revocation terminates every active transport
      // admitted under this client without depending on the revoked client
      // issuing another request.

      this.authorityBus?.publish({ kind: "client_revoked", clientIds: [clientId] });
    }
    return revoked;
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const hashed = hashToken(request.token);
    const record = this.oauthStore.getAccessToken(hashed);
    this.oauthStore.deleteAccessToken(hashed);
    this.oauthStore.deleteRefreshToken(hashed);
    if (record) {
      // K-REV-008: publish the EXACT credential fingerprint so only sessions
      // admitted under this token are terminated. Other tokens of the same
      // client keep their sessions.
      this.authorityBus?.publish({
        kind: "token_revoked",
        clientIds: [record.clientId],
        accessTokenSha256: hashed,
      });
    }
  }

  close(): void {
    clearInterval(this.maintenanceTimer);
    clearInterval(this.expiryScanTimer);
    this.oauthStore.close();
  }

  /** K-REV-021: last observed durable authority snapshot for reconciliation. */
  private knownAuthoritySnapshot?: Map<string, { tokenHashes: Set<string>; scopes: string[] }>;

  /**
   * K-REV-021: diff the durable authority state against the last snapshot
   * and publish every externally committed change:
   * - a client that disappeared → client_revoked;
   * - an access token that disappeared → token_revoked (exact fingerprint);
   * - a scope ceiling that shrank → scope_ceiling_narrowed.
   * Work is bounded to live authorities (indexed lookups, DCR ceiling).
   */
  private reconcileExternalRevocations(): void {
    const live = this.oauthStore.listClientAuthorities();
    const liveIds = new Set(live.map((entry) => entry.clientId));
    const previous = this.knownAuthoritySnapshot;
    if (previous !== undefined) {
      for (const [clientId, known] of previous) {
        if (!liveIds.has(clientId)) {
          this.authorityBus?.publish({ kind: "client_revoked", clientIds: [clientId] });
          continue;
        }
        const now = live.find((entry) => entry.clientId === clientId)!;
        for (const tokenHash of known.tokenHashes) {
          if (!now.tokenHashes.includes(tokenHash)) {
            this.authorityBus?.publish({
              kind: "token_revoked",
              clientIds: [clientId],
              accessTokenSha256: tokenHash,
            });
          }
        }
        const ceilingShrank = known.scopes.length > 0
          && (now.scopes.length === 0 || !known.scopes.every((scope) => now.scopes.includes(scope)));
        if (ceilingShrank) {
          this.authorityBus?.publish({
            kind: "scope_ceiling_narrowed",
            clientIds: [clientId],
            narrowedScopes: now.scopes,
          });
        }
      }
    }
    this.knownAuthoritySnapshot = new Map(
      live.map((entry) => [entry.clientId, { tokenHashes: new Set(entry.tokenHashes), scopes: entry.scopes }]),
    );
  }

  /** K-REV (Batch A2): announce expired access tokens to the authority bus. */
  private publishExpiredTokens(expired: { clientId: string; tokenHash: string }[]): void {
    for (const expiredToken of expired) {
      this.authorityBus?.publish({
        kind: "token_revoked",
        clientIds: [expiredToken.clientId],
        accessTokenSha256: expiredToken.tokenHash,
      });
    }
  }

  private validCodeRecord(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): AuthorizationCodeRecord {
    const record = this.codes.get(authorizationCode);
    if (!record || record.clientId !== client.client_id || record.expiresAtMs < Date.now()) {
      throw new InvalidGrantError("Invalid authorization code");
    }
    return record;
  }

  private issueTokens(
    clientId: string,
    scopes: string[],
    resource?: URL,
    consumedRefreshTokenHash?: string,
  ): OAuthTokens {
    const now = Math.floor(Date.now() / 1000);
    const accessToken = randomToken();
    const refreshToken = randomToken();
    const accessExpiresAt = now + this.config.accessTokenTtlSeconds;
    const refreshExpiresAt = now + this.config.refreshTokenTtlSeconds;

    const saved = this.oauthStore.saveTokenPair(
      {
        accessTokenHash: hashToken(accessToken),
        accessToken: {
          clientId,
          scopes,
          expiresAt: accessExpiresAt,
          resource: resource?.href,
        },
        refreshTokenHash: hashToken(refreshToken),
        refreshToken: {
          clientId,
          scopes,
          expiresAt: refreshExpiresAt,
          resource: resource?.href,
        },
      },
      consumedRefreshTokenHash,
    );
    if (!saved) {
      throw new InvalidGrantError("Invalid refresh token");
    }

    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: this.config.accessTokenTtlSeconds,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }
}

function authorizationFormFields(
  client: OAuthClientInformationFull,
  params: AuthorizationParams,
): Record<string, string | undefined> {
  return {
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: params.redirectUri,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
    scope: params.scopes?.join(" "),
    state: params.state,
    resource: params.resource?.href,
  };
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

/** K-REV-008: canonical access-token fingerprint shared with session state. */
export const oauthAccessTokenFingerprint = hashToken;
