/**
 * Auth-mode derivation for the HTTP surface: OAuth provider + bearer
 * middleware when authMode=oauth, otherwise undefined. Extracted verbatim
 * from src/server.ts (P1.2); the createServer closures become an explicit
 * dependency object.
 */
import type { Request, Response } from "express";
import { resourceUrlFromServerUrl } from "@modelcontextprotocol/server";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter, requireBearerAuth } from "@modelcontextprotocol/server-legacy/auth";
import type { ServerConfig } from "../config.js";
import type { EffectiveMcpProfile } from "../mcp/connection-context.js";
import { SingleUserOAuthProvider } from "../oauth-provider.js";

export interface IngressAuthorityProfile {
  readonly listenerKind: "owner_tunnel" | "owner_oauth" | "external_reviewer_oauth";
  readonly requireOAuth: boolean;
  readonly allowTunnelIdentity: boolean;
  readonly permittedToolProfiles: readonly EffectiveMcpProfile[];
}

export interface DerivedAuth {
  /** True ONLY when the owner listener itself uses OAuth (never conflated with publicMcp in tunnel mode). */
  readonly oauthEnabled: boolean;
  /** True when the separate public OAuth / external reviewer listener is enabled. */
  readonly publicOAuthEnabled: boolean;
  readonly oauthProvider: SingleUserOAuthProvider | null;
  /** Owner-listener bearer gate (undefined in tunnel mode so existing tunnel access never regresses). */
  readonly bearerAuth: ((req: Request, res: Response, next: (error?: unknown) => void) => void) | undefined;
  /** Public-listener bearer gate (always present when publicMcp or owner OAuth is enabled). */
  readonly publicBearerAuth: ((req: Request, res: Response, next: (error?: unknown) => void) => void) | undefined;
  readonly resourceServerUrl: URL | undefined;
  /**
   * The OWNER app's OAuth router instance from deriveAuth (constructed once,
   * mounted ONLY when config.authMode === "oauth").
   */
  readonly oauthRouter: import("express").RequestHandler | undefined;
  readonly ownerIngressProfile: IngressAuthorityProfile;
  readonly publicIngressProfile: IngressAuthorityProfile | undefined;
}

/**
 * Resolve the canonical MCP resource URL from `publicBaseUrl`, preserving any
 * publication path prefix (e.g. Ocliv `https://host/r/<pub_id>` ->
 * `https://host/r/<pub_id>/mcp`) instead of discarding it via `new URL("/mcp", ...)`.
 */
export function resolveMcpResourceUrl(publicBaseUrl: string): URL {
  const base = new URL(publicBaseUrl);
  const normalizedPath = base.pathname.replace(/\/+$/, "");
  base.pathname = normalizedPath.endsWith("/mcp") ? normalizedPath : `${normalizedPath}/mcp`;
  base.search = "";
  base.hash = "";
  return base;
}

export function deriveAuth(config: ServerConfig): DerivedAuth {
  // K-WAKE-R2-011: Separate OAuth service initialization from listener-specific
  // authentication policy so enabling publicMcp alongside tunnel mode NEVER
  // mounts OAuth or bearerAuth onto the trusted loopback tunnel listener.
  const ownerOAuthEnabled = config.authMode === "oauth";
  const publicOAuthEnabled = Boolean(config.publicMcp?.enabled && config.publicBaseUrl);
  const initializeOAuthService = ownerOAuthEnabled || publicOAuthEnabled;

  let oauthProvider: SingleUserOAuthProvider | null = null;
  let sharedBearerAuth:
    | ((req: Request, res: Response, next: (error?: unknown) => void) => void)
    | undefined;
  let resourceServerUrl: URL | undefined;
  let ownerOAuthRouter: import("express").RequestHandler | undefined;

  if (initializeOAuthService) {
    const mcpUrl = resolveMcpResourceUrl(config.publicBaseUrl);
    resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
    oauthProvider = new SingleUserOAuthProvider(config.oauth, mcpUrl, config.stateDir, config.stateAccess);
    const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceServerUrl);
    const admissibleScopes = new Set(config.oauth.scopes.length > 0 ? config.oauth.scopes : ["kontrol"]);
    const baseBearerAuth = requireBearerAuth({
      verifier: oauthProvider,
      // K-WAKE-INGRESS-002: Do NOT require broad scopes[0] ("kontrol") on every
      // bearer token; narrow scopes such as "kontrol:external_reviewer" must be
      // admitted at the bearer boundary and enforced by session-authority.
      requiredScopes: [],
      resourceMetadataUrl,
    });
    sharedBearerAuth = (req: Request, res: Response, next: (error?: unknown) => void) => {
      baseBearerAuth(req, res, (err?: unknown) => {
        if (err) {
          next(err);
          return;
        }
        const grantedScopes = Array.isArray(req.auth?.scopes) ? req.auth.scopes : [];
        const hasAdmissibleScope = grantedScopes.some((scope) => admissibleScopes.has(scope));
        if (!hasAdmissibleScope) {
          res.setHeader(
            "WWW-Authenticate",
            `Bearer error="insufficient_scope", error_description="Token lacks an authorized Kontrol scope", resource_metadata="${resourceMetadataUrl}"`,
          );
          res.status(403).json({
            error: "insufficient_scope",
            error_description: "Token lacks an authorized Kontrol scope.",
          });
          return;
        }
        next();
      });
    };
    if (ownerOAuthEnabled) {
      ownerOAuthRouter = mcpAuthRouter({
        provider: oauthProvider,
        issuerUrl: new URL(config.publicBaseUrl),
        baseUrl: new URL(config.publicBaseUrl),
        resourceServerUrl,
        scopesSupported: config.oauth.scopes,
        resourceName: "Kontrol",
      });
    }
  }

  const ownerIngressProfile: IngressAuthorityProfile = ownerOAuthEnabled
    ? {
        listenerKind: "owner_oauth",
        requireOAuth: true,
        allowTunnelIdentity: false,
        permittedToolProfiles: [
          "owner",
          "interactive_reviewer",
          "browser_reviewer",
          "external_invocation_reviewer",
          "worker",
          "participant",
        ],
      }
    : {
        listenerKind: "owner_tunnel",
        requireOAuth: false,
        allowTunnelIdentity: true,
        permittedToolProfiles: [
          "owner",
          "interactive_reviewer",
          "browser_reviewer",
          "external_invocation_reviewer",
          "worker",
          "participant",
        ],
      };

  const publicIngressProfile: IngressAuthorityProfile | undefined = publicOAuthEnabled
    ? {
        listenerKind: "external_reviewer_oauth",
        requireOAuth: true,
        allowTunnelIdentity: false,
        permittedToolProfiles: ["owner", "interactive_reviewer", "external_invocation_reviewer"],
      }
    : undefined;

  return {
    oauthEnabled: ownerOAuthEnabled,
    publicOAuthEnabled,
    oauthProvider,
    bearerAuth: ownerOAuthEnabled ? sharedBearerAuth : undefined,
    publicBearerAuth: sharedBearerAuth,
    resourceServerUrl,
    oauthRouter: ownerOAuthRouter,
    ownerIngressProfile,
    publicIngressProfile,
  };
}
