import { timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expandHomePath, isPathInsideRoot } from "./roots.js";
import type { PeerServerConfig } from "./peer/config-types.js";
import { loadPeerCredentialFile } from "./peer/credentials.js";
import type { LoggingConfig, LogFormat, LogLevel } from "./logger.js";
import type { OAuthConfig } from "./oauth-provider.js";
import type { PolicyConfig } from "./policy.js";
import { loadPolicyConfig, policyCanAsk } from "./policy.js";
import { kontrolSkillsDir, loadKontrolFiles, type WebUiProviderReturnPathConfig } from "./user-config.js";
import { DEFAULT_DIRECT_APPROVAL_REATTACH_GRACE_MS } from "./policy-approval-defaults.js";
import { parseIngressProfilesEnv, validateIngressProfiles } from "./ingress/validate.js";
import { isUnspecifiedAddress } from "./ingress/host-policy.js";
import type { IngressConfig } from "./ingress/types.js";
import { projectRootForModule, resolveStateDirectory, type StateOwnershipContext } from "./state-directory.js";

export type ToolMode = "minimal" | "full" | "codex";
export type WidgetMode = "off" | "changes" | "full";
export type AuthMode = "oauth" | "tunnel";
const DEFAULT_OAUTH_ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const DEFAULT_OAUTH_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

/** K-REV (Batch A2): default expiry-scan cadence for stream termination. */
const DEFAULT_EXPIRY_SCAN_INTERVAL_MS = 30_000;

export interface ServerConfig {
  host: string;
  port: number;
  oauth: OAuthConfig;
  authMode: AuthMode;
  /**
   * Legacy tunnel token, retained only so older callers can inspect the
   * configuration during migration. Tunnel mode deliberately does not use it
   * as an MCP bearer gate; the Secure MCP Tunnel is the trust boundary.
   */
  tunnelToken?: string;
  /** Secret injected by the managed tunnel for WebUI reviewer authority. */
  tunnelReviewerSecret?: string;
  allowedRoots: string[];
  allowedHosts: string[];
  publicBaseUrl: string;
  toolMode: ToolMode;
  widgets: WidgetMode;
  /** Expose a tiny App SDK diagnostic resource/tool for host troubleshooting. */
  workspaceAppSmokeEnabled: boolean;
  stateDir: string;
  /** State-directory ownership context (profile/launcher/checkout binding). */
  stateAccess: StateOwnershipContext;
  worktreeRoot: string;
  managedWorktreeProjectLimit: number;
  managedWorktreeGlobalLimit: number;
  managedWorktreeRetentionMs: number;
  goalsEnabled: boolean;
  skillsEnabled: boolean;
  skillPaths: string[];
  kontrolSkillsDir: string;
  agentDir: string;
  logging: LoggingConfig;
  acpEnabled: boolean;
  acpKnownAgents: Array<{ name: string; url: string; description?: string; requiredExecutionCapabilities?: string[] }>;
  acpSharedSecret?: string;
  /** Shared secret used by the coding agent (worker) for ACP registration/calls. */
  acpAgentSecret?: string;
  /** Shared secret used by the reviewer (WebUI) for ACP calls. */
  acpReviewerSecret?: string;
  /** Narrowly scoped secret for automated WebUI/ChatGPT reviewer connections (no globalRecoveryCapability). */
  webuiReviewerSecret?: string;
  /** Default browser profile ID for automated WebUI supervision (KONTROL_WEBUI_BROWSER_PROFILE_ID). */
  webuiBrowserProfileId?: string;
  /** Default settlement mode for native_cdp WebUI routes (KONTROL_WEBUI_SETTLEMENT_MODE). */
  webuiSettlementMode?: "reviewer_only" | "delivery_scoped_client";
  /** Default WebUI provider (KONTROL_WEBUI_PROVIDER). */
  webuiProvider?: string;
  /** Expected authenticated principal ID for configured delivery_scoped_client return path (KONTROL_WEBUI_RETURN_PATH_PRINCIPAL_ID). */
  webuiReturnPathPrincipalId?: string;
  /** Expected connector identity for configured delivery_scoped_client return path (KONTROL_WEBUI_CONNECTOR_IDENTITY). */
  webuiConnectorIdentity?: string;
  /** Optional per-provider return-path overrides (`chatgpt`, `gemini`, etc.; KONTROL_WEBUI_RETURN_PATHS_JSON). */
  webuiReturnPaths?: Record<string, WebUiProviderReturnPathConfig>;
  /** Tunnel-service-agnostic authenticated client connector credentials (strictly role="client"). */
  clientConnectors?: import("./user-config.js").KontrolClientConnectorCredential[];
  /** Additional operator-configured cloud-protected path globs (KONTROL_WEBUI_EXTRA_PROTECTED_PATHS). */
  webuiExtraProtectedPaths?: string[];
  /** Deployment profile parsed once at the config boundary. */
  deploymentProfile: "workspace_only" | "acp_enabled" | "webui_supervised";
  /** Explicit deployment capability requirements (Section 12; KONTROL_REQUIRED_CAPABILITIES). */
  requiredCapabilities?: string[];
  /** Optional explicit Chromium executable for private reviewer browser profiles. */
  reviewBrowserChromePath?: string;
  /** Optional user-data-dir of an already-running official Chrome with loopback DevToolsActivePort (detach-only, never closes the user's browser). */
  reviewBrowserAttachUserDataDir?: string;
  /**
   * P0 #9: secret Kontrol presents to ADAPTERS on outbound /runs, cancel, and
   * probe calls. Distinct from acpSharedSecret (legacy operator ingress) so
   * the adapter credential never doubles as a broad-authority operator key.
   */
  acpAdapterSecret?: string;
  /** Network access inside scheduled read-only ACP sandboxes; host access is opt-in. */
  readOnlyExecutionNetworkPolicy: "disabled" | "host";
  policy: PolicyConfig;
  /** P1 #50: Secret required for /diagnostics access (even on loopback). */
  diagnosticsSecret?: string;
  /** P1 #22: centralized supervisor/verifier runtime configuration. */
  /**
   * Server-side approval presentation gate. When true (default) a human
   * policy-approval decision is accepted only for a card the reviewer context
   * presented and acknowledged. Disabling is a break-glass/test-harness setting.
   */
  approvalPresentationEnforcement: boolean;
  supervisorMaxInflight: number;
  /** Default supervisor decision mode for newly created missions (persisted on each run). */
  supervisorDecisionMode: "deterministic" | "webui_guarded";
  /** Maximum byte budget for canonical supervisor evaluation packets before fail-closed truncation. */
  supervisorModelMaxInputBytes: number;
  /** Durable watchdog ceiling (ms) for an unresolved WebUI supervisor decision turn. */
  supervisorWebUiTimeoutMs: number;
  verifyMaxInflight: number;
  verifySandbox: boolean;
  /** P0.3: explicit MCP memory budget override in bytes (optional). */
  mcpMemoryBudgetBytes?: number;
  /** P0.3: database integrity monitor self-test delay (test hook, ms). */
  integrityTestDelayMs?: number;
  /** P0.3: ACP dispatch handshake window in ms (optional override). */
  acpDispatchTimeoutMs?: number;
  /** P0.3: explicit bubblewrap path; never read from process.env in depth. */
  verifySandboxExecutable?: string;
  childEnvironmentAllowlist: string[];
  /**
   * P0.3: launcher-provided build identity, parsed once here at the config
   * boundary. Deep implementation code reads this field instead of touching
   * process.env.
   */
  expectedBuildId?: string;
  /** Launcher-owned immutable generation identity for diagnostics. */
  launchGenerationId?: string;
  /**
   * P0.5: explicit operator escape hatch. When true, mutations proceed even
   * when the review checkpoint backend is unavailable (untracked mutations).
   * Default false — fail closed. Automatic fallback is never acceptable for
   * a review-safe boundary; this must be set deliberately by the operator.
   */
  allowUntrackedMutation: boolean;
  /** P1 #14: process-session resource controls (all optional, validated). */
  processMaxRunning?: number;
  processMaxRunningPerOwner?: number;
  processIdleTimeoutMs?: number;
  processMaxRuntimeMs?: number;
  processMaxBufferCharacters?: number;
  processReaperIntervalMs?: number;
  verifyToolchainPaths: string[];
  webhookEnabled: boolean;
  webhookAllowedHosts: string[];
  /** Bounded MCP request admission limits. */
  mcpMaxInflight: number;
  mcpMaxInflightPerSession: number;
  mcpMaxQueue: number;
  mcpMaxQueuePerSession: number;
  /** Independent cap for parked event/review/terminal waiters. */
  mcpMaxWaiters: number;
  mcpMaxWaitersPerSession: number;
  mcpMaxWaiterQueue: number;
  /**
   * Independent cap for Workspace App resource reads. Deliberately not shared
   * with execution admission: a large serialization workload must never be
   * able to starve coding tool calls, and coding traffic must not be able to
   * evict resource reads either.
   */
  mcpMaxResourceReads: number;
  mcpMaxResourceReadsPerClient: number;
  mcpMaxResourceReadQueue: number;
  /** Maximum time a request may wait for an admission slot. */
  mcpAdmissionTimeoutMs: number;
  /** Short queue deadline for interactive clients; durable workers use mcpAdmissionTimeoutMs. */
  mcpInteractiveAdmissionTimeoutMs: number;
  /** Grace period protecting recently present browser transports from cap reclaim. */
  mcpSessionReclaimGraceMs: number;
  /** Interval for standalone MCP SSE keep-alive comments. */
  mcpSseHeartbeatMs: number;
  mcpSseMaxStallMs: number;
  mcpShutdownDrainMs: number;
  mcpOperationCancelGraceMs: number;
  /** Maximum execution time for ordinary, non-waiter MCP requests. */
  mcpExecutionTimeoutMs: number;
  /** Periodic maintenance scheduling and wall-clock budget. */
  maintenanceIntervalMs: number;
  maintenanceBudgetMs: number;
  /** Idempotency tombstone retention for committed adapter telemetry receipts. */
  telemetryIngressRetentionMs: number;
  /** Diagnostic integrity scheduling and worker deadline. */
  integrityIntervalMs: number;
  integrityDeadlineMs: number;
  /** @deprecated use mcpAdmissionTimeoutMs. */
  mcpRequestDeadlineMs: number;
  /** Default blocking policy-approval lifetime. */
  policyApprovalTimeoutMs: number;
  /** Human decision window for a direct (non-blocking) tool approval. */
  policyDirectApprovalTtlMs: number;
  /** Grace period for reconnecting a direct MCP approval after its caller disappears. */
  policyDirectApprovalReattachGraceMs: number;
  mcpUnusedSessionIdleMs: number;
  mcpEphemeralSessionIdleMs: number;
  mcpReusableSessionIdleMs: number;
  mcpSessionReaperIntervalMs: number;
  /** Retention for trusted logical-client continuity after transport loss. */
  mcpLogicalContinuityRetentionMs: number;
  /** Retained inactive logical-client metric rows; active clients are never evicted. */
  mcpClientMetricsHistoryLimit: number;
  mcpSessionMaxPerClient: number;
  /** K-REV-019: deterministic admission barrier for revocation-race tests (0 in production). */
  mcpAdmissionDelayMs: number;
  mcpSessionSoftCap: number;
  mcpSessionHardCap: number;
  /** Require an MCP client catalog acknowledgement before tools/call. */
  mcpToolCatalogAckRequired?: boolean;
  /** Filesystem snapshot admission + retention limits (P0/P1 storage hardness). */
  fsSnapshot: FilesystemSnapshotConfig;
  /**
   * Optional, strictly opt-in peer listener configuration (e.g. for a Meta
   * Muse integration). Undefined unless KONTROL_PEER_ENABLED=1. Peers are
   * independently authenticated and scoped; this never changes AuthMode or
   * owner/ACP credential behavior.
   */
  peer?: PeerServerConfig;
  /**
   * Optional, strictly opt-in public OAuth MCP listener (P0-02). Undefined
   * unless KONTROL_PUBLIC_MCP_ENABLED=1; loadConfig refuses any deployment
   * that enables it outside authMode=oauth or with a wildcard bind host.
   * Serves only the OAuth-authenticated /mcp surface for public ingress —
   * the tunnel-mode owner listener is never exposed through it.
   */
  publicMcp?: {
    enabled: true;
    port: number;
    bindHost: string;
    /** Edge-limiter caps (F2-1): successful OAuth-surface requests per minute per req.ip. */
    edgeOAuthSurfaceMaxPerMinute: number;
    /** /mcp tool-traffic requests per minute per req.ip. */
    edgeMcpMaxPerMinute: number;
    /** POST /authorize attempts per sliding 5-minute window per req.ip before 429s. */
    edgeAuthorizeMaxAttemptsPerWindow: number;
  };
  /**
   * Optional, strictly opt-in ingress profile configuration (PR-A). Undefined
   * unless KONTROL_INGRESS_PROFILES is set. Purely declarative here: wiring
   * into live listeners arrives in a later PR.
   */
  ingress?: IngressConfig;
}

function parsePort(value: string | number | undefined): number {
  if (value === undefined || value === "") return 7676;

  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${value}`);
  }

  return port;
}

function parseAllowedRoots(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) {
    const roots = value.map((entry) => entry.trim()).filter(Boolean);
    if (roots.length === 0) {
      throw new Error("KONTROL_ALLOWED_ROOTS must contain at least one explicit directory; refusing an implicit process.cwd() filesystem boundary");
    }
    return roots.map((root) => resolve(expandHomePath(root)));
  }

  const rawRoots =
    value
      ?.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean) ?? [];

  if (rawRoots.length === 0) {
    throw new Error("KONTROL_ALLOWED_ROOTS must contain at least one explicit directory; refusing an implicit process.cwd() filesystem boundary");
  }
  return rawRoots.map((root) => resolve(expandHomePath(root)));
}

function parseAllowedHosts(value: string | string[] | undefined, derivedHosts: string[]): string[] {
  if (Array.isArray(value)) {
    return normalizeAllowedHosts(value, derivedHosts);
  }

  const rawHosts =
    value
      ?.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean) ?? [];

  return normalizeAllowedHosts(rawHosts, derivedHosts);
}

function normalizeAllowedHosts(rawHosts: string[], derivedHosts: string[]): string[] {
  const hosts = rawHosts.length > 0 ? rawHosts : derivedHosts;
  if (hosts.includes("*")) return ["*"];
  return Array.from(new Set(hosts.map((host) => host.trim()).filter(Boolean)));
}

function parseBoolean(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(value?.toLowerCase() ?? "");
}

/** Filesystem snapshot admission + retention limits. All optional except the
 * store watermarks; an unset admission limit is unbounded. */
export interface FilesystemSnapshotConfig {
  /** Maximum files captured in a single tree snapshot. Unset = unbounded. */
  maxFiles?: number;
  /** Maximum logical bytes captured in a single tree snapshot. Unset = unbounded. */
  maxBytes?: number;
  /** Maximum bytes read for any single file during capture. Unset = unbounded. */
  maxFileBytes?: number;
  /** Store high-water mark; GC is attempted above it and new captures fail closed above it. */
  highWaterBytes?: number;
  /** Store low-water mark; captures resume once the store drops to/below it. */
  lowWaterBytes?: number;
  /** Retention (ms) for terminal-session unpinned snapshots before GC. */
  retentionMs?: number;
  /** Number of most-recent terminal snapshots per workspace to retain after TTL. */
  retainPerWorkspace?: number;
  /** Orphan grace (ms): very new unpinned objects are never reaped within this window. */
  orphanGraceMs?: number;
  /** P1.6: additional directory names excluded from snapshot capture. */
  excludedDirectories: string[];
}

const DEFAULT_FS_SNAPSHOT_HIGH_WATER_BYTES = 40 * 1024 * 1024 * 1024;
const DEFAULT_FS_SNAPSHOT_LOW_WATER_BYTES = 25 * 1024 * 1024 * 1024;
const DEFAULT_FS_SNAPSHOT_RETENTION_MS = 30 * 24 * 60 * 60_000;
const DEFAULT_FS_SNAPSHOT_RETAIN_PER_WORKSPACE = 10;
const DEFAULT_FS_SNAPSHOT_ORPHAN_GRACE_MS = 5 * 60_000;

function parseFsSnapshotConfig(env: NodeJS.ProcessEnv): FilesystemSnapshotConfig {
  const parsed: FilesystemSnapshotConfig = {
    maxFiles: parseOptionalPositiveInteger(env.KONTROL_FS_SNAPSHOT_MAX_FILES, "KONTROL_FS_SNAPSHOT_MAX_FILES"),
    maxBytes: parseOptionalPositiveInteger(env.KONTROL_FS_SNAPSHOT_MAX_BYTES, "KONTROL_FS_SNAPSHOT_MAX_BYTES"),
    maxFileBytes: parseOptionalPositiveInteger(env.KONTROL_FS_SNAPSHOT_MAX_FILE_BYTES, "KONTROL_FS_SNAPSHOT_MAX_FILE_BYTES"),
    highWaterBytes: parseOptionalPositiveInteger(env.KONTROL_FS_SNAPSHOT_STORE_HIGH_WATER_BYTES, "KONTROL_FS_SNAPSHOT_STORE_HIGH_WATER_BYTES")
      ?? DEFAULT_FS_SNAPSHOT_HIGH_WATER_BYTES,
    lowWaterBytes: parseOptionalPositiveInteger(env.KONTROL_FS_SNAPSHOT_STORE_LOW_WATER_BYTES, "KONTROL_FS_SNAPSHOT_STORE_LOW_WATER_BYTES")
      ?? DEFAULT_FS_SNAPSHOT_LOW_WATER_BYTES,
    retentionMs: parseOptionalPositiveInteger(env.KONTROL_FS_SNAPSHOT_RETENTION_MS, "KONTROL_FS_SNAPSHOT_RETENTION_MS")
      ?? DEFAULT_FS_SNAPSHOT_RETENTION_MS,
    retainPerWorkspace: parseOptionalPositiveInteger(env.KONTROL_FS_SNAPSHOT_RETAIN_PER_WORKSPACE, "KONTROL_FS_SNAPSHOT_RETAIN_PER_WORKSPACE")
      ?? DEFAULT_FS_SNAPSHOT_RETAIN_PER_WORKSPACE,
    orphanGraceMs: parseOptionalPositiveInteger(env.KONTROL_FS_SNAPSHOT_ORPHAN_GRACE_MS, "KONTROL_FS_SNAPSHOT_ORPHAN_GRACE_MS")
      ?? DEFAULT_FS_SNAPSHOT_ORPHAN_GRACE_MS,
    // P1.6: operator-extended capture exclusions (comma-separated directory
    // names). These ADD to the default generated/cache exclusions. Directory
    // names may contain hyphens/dots, so this is a plain string list — not
    // the environment-variable allowlist parser.
    excludedDirectories: parseStringList(env.KONTROL_FS_SNAPSHOT_EXCLUDED_DIRS, []),
  };
  if (parsed.lowWaterBytes !== undefined && parsed.highWaterBytes !== undefined && parsed.lowWaterBytes > parsed.highWaterBytes) {
    throw new Error(
      `KONTROL_FS_SNAPSHOT_STORE_LOW_WATER_BYTES=${parsed.lowWaterBytes} must not exceed KONTROL_FS_SNAPSHOT_STORE_HIGH_WATER_BYTES=${parsed.highWaterBytes}.`,
    );
  }
  return parsed;
}

function parseToolMode(env: NodeJS.ProcessEnv): ToolMode {
  const mode = env.KONTROL_TOOL_MODE;
  if (mode === "minimal" || mode === "full" || mode === "codex") return mode;
  if (mode) throw new Error(`Invalid KONTROL_TOOL_MODE: ${mode}`);

  if (env.KONTROL_MINIMAL_TOOLS !== undefined) {
    return parseBoolean(env.KONTROL_MINIMAL_TOOLS) ? "minimal" : "full";
  }
  return "minimal";
}

function parseLogLevel(value: string | undefined): LogLevel {
  if (!value || value === "info") return "info";
  if (["silent", "error", "warn", "debug"].includes(value)) return value as LogLevel;

  throw new Error(`Invalid KONTROL_LOG_LEVEL: ${value}`);
}

function parseLogFormat(value: string | undefined): LogFormat {
  if (!value || value === "json") return "json";
  if (value === "pretty") return "pretty";

  throw new Error(`Invalid KONTROL_LOG_FORMAT: ${value}`);
}

function parsePathList(value: string | undefined): string[] {
  return (
    value
      ?.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean) ?? []
  );
}

function parseEnvironmentAllowlist(value: string | undefined): string[] {
  return parsePathList(value).filter((key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key));
}

function parseStringList(value: string | undefined, fallback: string[]): string[] {
  const entries = value
    ?.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  return entries && entries.length > 0 ? entries : fallback;
}

function parsePositiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error(`Invalid ${name}: must be a positive integer (got "${value}")`);
  }
  return Math.floor(parsed);
}

/** P1 #14: like parsePositiveInteger but returns undefined when unset. */
function parseOptionalPositiveInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value === "") return undefined;
  return parsePositiveInteger(value, 0, name);
}

function parseLoggingConfig(env: NodeJS.ProcessEnv): LoggingConfig {
  return {
    level: parseLogLevel(env.KONTROL_LOG_LEVEL),
    format: parseLogFormat(env.KONTROL_LOG_FORMAT),
    requests: env.KONTROL_LOG_REQUESTS === undefined ? true : parseBoolean(env.KONTROL_LOG_REQUESTS),
    assets: parseBoolean(env.KONTROL_LOG_ASSETS),
    toolCalls: env.KONTROL_LOG_TOOL_CALLS === undefined ? true : parseBoolean(env.KONTROL_LOG_TOOL_CALLS),
    shellCommands: parseBoolean(env.KONTROL_LOG_SHELL_COMMANDS),
    trustProxy: parseTrustProxy(env.KONTROL_TRUST_PROXY),
  };
}

/**
 * P1 #7: replace the boolean trust-proxy model with an Express-compatible
 * specification. Accepted values: unset/empty (no proxy trusted), a hop count
 * ("1", "2", ...), "loopback", or "true" (legacy trust-all, deprecated).
 */
function parseTrustProxy(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (/^\d+$/.test(value)) {
    if (Number(value) < 1) return undefined;
    return value;
  }
  const normalized = value.toLowerCase();
  if (normalized === "false" || normalized === "0") return undefined;
  if (normalized === "loopback") return "loopback";
  if (parseBoolean(value)) {
    console.warn(
      "[kontrol] KONTROL_TRUST_PROXY=true is deprecated: it lets any direct caller spoof CF-Connecting-IP / X-Forwarded-For. Set KONTROL_TRUST_PROXY=<hop count> (e.g. 1) or 'loopback' instead.",
    );
    return "true";
  }
  throw new Error(`Invalid KONTROL_TRUST_PROXY: ${value} (use a hop count like 1, "loopback", or "true" for legacy trust-all)`);
}

function parseWidgetMode(value: string | undefined): WidgetMode {
  // Full mode mounts the WebUI iframe for every tool result, which causes an
  // avoidable host-connection prompt on routine reads/searches/commands. Keep
  // the interactive surface for workspace and change-review cards by default.
  if (!value) return "changes";
  if (value === "full") return "full";
  if (value === "off" || value === "changes") return value;

  throw new Error(`Invalid KONTROL_WIDGETS: ${value}`);
}

function parseAcpKnownAgents(
  value: string | Array<{ name: string; url: string; description?: string; requiredExecutionCapabilities?: string[] }> | undefined,
): Array<{ name: string; url: string; description?: string; requiredExecutionCapabilities?: string[] }> {
  if (Array.isArray(value)) {
    return value.map((entry, index) => {
      if (!entry || typeof entry !== "object" || typeof entry.name !== "string" || !entry.name.trim()
        || typeof entry.url !== "string" || !/^https?:\/\//i.test(entry.url)) {
        throw new Error(`Invalid configured ACP agent at index ${index}: name and HTTP URL are required`);
      }
      const requiredExecutionCapabilities = entry.requiredExecutionCapabilities;
      if (requiredExecutionCapabilities !== undefined && (!Array.isArray(requiredExecutionCapabilities)
        || requiredExecutionCapabilities.some((capability) => typeof capability !== "string"
          || !/^[a-z][a-z0-9_.-]{0,63}$/.test(capability)))) {
        throw new Error(`Invalid requiredExecutionCapabilities for ACP agent ${entry.name}`);
      }
      return {
        name: entry.name.trim(),
        url: entry.url,
        ...(typeof entry.description === "string" ? { description: entry.description } : {}),
        ...(requiredExecutionCapabilities ? { requiredExecutionCapabilities: [...new Set(requiredExecutionCapabilities)] } : {}),
      };
    });
  }
  if (!value) return [];

  return value.split(",").map((entry) => {
    const [name, url, ...descParts] = entry.trim().split("=");
    if (!name || !url) {
      throw new Error(
        `Invalid ACP agent entry: "${entry}". Use format: name=url or name=url=description`,
      );
    }
    return { name, url, description: descParts.join("=") || undefined };
  });
}

function parseOAuthConfig(
  env: NodeJS.ProcessEnv,
  ownerToken: string | undefined,
  required: boolean,
): OAuthConfig {
  const resolvedToken = env.KONTROL_OAUTH_OWNER_TOKEN ?? ownerToken;
  if (required) {
    if (!resolvedToken) {
      throw new Error("KONTROL_OAUTH_OWNER_TOKEN is required for Kontrol OAuth. Run: kontrol init");
    }
    if (resolvedToken.length < 16) {
      throw new Error("KONTROL_OAUTH_OWNER_TOKEN must be at least 16 characters long.");
    }
  }
  return {
    ownerToken: resolvedToken ?? "",
    accessTokenTtlSeconds: parsePositiveInteger(
      env.KONTROL_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
      DEFAULT_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
      "KONTROL_OAUTH_ACCESS_TOKEN_TTL_SECONDS",
    ),
    refreshTokenTtlSeconds: parsePositiveInteger(
      env.KONTROL_OAUTH_REFRESH_TOKEN_TTL_SECONDS,
      DEFAULT_OAUTH_REFRESH_TOKEN_TTL_SECONDS,
      "KONTROL_OAUTH_REFRESH_TOKEN_TTL_SECONDS",
    ),
    scopes: parseStringList(env.KONTROL_OAUTH_SCOPES, ["kontrol"]),
    allowedRedirectHosts: parseStringList(env.KONTROL_OAUTH_ALLOWED_REDIRECT_HOSTS, [
      "chatgpt.com",
      "localhost",
      "127.0.0.1",
    ]),
    // K-REV (Batch A2): access-token expiry scan cadence.
    expiryScanIntervalMs: parsePositiveInteger(
      env.KONTROL_OAUTH_EXPIRY_SCAN_INTERVAL_MS,
      DEFAULT_EXPIRY_SCAN_INTERVAL_MS,
      "KONTROL_OAUTH_EXPIRY_SCAN_INTERVAL_MS",
    ),
  };
}

function parseAuthMode(value: string | undefined): AuthMode {
  if (!value || value === "oauth") return "oauth";
  if (value === "tunnel") return "tunnel";
  throw new Error(`Invalid KONTROL_AUTH_MODE: ${value}. Expected "oauth" or "tunnel".`);
}

function parseReadOnlyExecutionNetworkPolicy(value: string | undefined): "disabled" | "host" {
  if (!value || value === "disabled") return "disabled";
  if (value === "host") return "host";
  throw new Error(`Invalid KONTROL_READ_ONLY_NETWORK_POLICY: ${value}. Expected "disabled" or "host".`);
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function defaultStateDir(): string {
  return join(homedir(), ".local", "share", "kontrol");
}

function defaultWorktreeRoot(): string {
  return join(homedir(), ".kontrol", "worktrees");
}

function defaultAgentDir(): string {
  return join(homedir(), ".codex");
}

/**
 * ACP role-separation invariant (P1 #5): agent/reviewer/adapter secrets must be
 * strong, distinct random values. Equal or short secrets undermine first-match
 * role resolution and make brute force feasible. The legacy shared secret is
 * accepted as an explicit compatibility mode only — it cannot satisfy the
 * strength requirement on its own.
 */
function validateAcpSecrets(env: NodeJS.ProcessEnv): void {
  if (env.KONTROL_ACP_ENABLED !== undefined && !parseBoolean(env.KONTROL_ACP_ENABLED)) return;

  const agent = env.KONTROL_ACP_AGENT_SECRET;
  const reviewer = env.KONTROL_ACP_REVIEWER_SECRET;
  const adapter = env.KONTROL_ACP_ADAPTER_SECRET;
  const shared = env.KONTROL_ACP_SHARED_SECRET;
  const configured = [agent, reviewer, adapter].filter((s): s is string => Boolean(s));

  const MIN_LENGTH = 32;
  for (const secret of configured) {
    if (secret.length < MIN_LENGTH) {
      throw new Error(
        `ACP secrets must be at least ${MIN_LENGTH} characters of high entropy (generate with: openssl rand -base64 48). Short secrets are rejected because the authenticated caller is untrusted-by-design.`,
      );
    }
  }
  const labels: Array<[string, string | undefined]> = [
    ["KONTROL_ACP_AGENT_SECRET", agent],
    ["KONTROL_ACP_REVIEWER_SECRET", reviewer],
    ["KONTROL_ACP_ADAPTER_SECRET", adapter],
  ];
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      const a = labels[i][1];
      const b = labels[j][1];
      if (a && b && a === b) {
        throw new Error(
          `${labels[i][0]} and ${labels[j][0]} are identical. Distinct per-role credentials are required: equal secrets undermine role separation and produce surprising first-match authorization.`,
        );
      }
    }
  }
  if (!configured.length && shared) {
    // Legacy compatibility mode is allowed but must itself be non-trivial.
    if (shared.length < MIN_LENGTH) {
      throw new Error(
        `KONTROL_ACP_SHARED_SECRET (legacy mode) must be at least ${MIN_LENGTH} characters. Prefer distinct KONTROL_ACP_AGENT_SECRET / KONTROL_ACP_REVIEWER_SECRET / KONTROL_ACP_ADAPTER_SECRET values.`,
      );
    }
  } else if (configured.length < 3 && shared) {
    // Partial configuration silently falls back to the shared secret for the
    // missing roles — that hides a misconfiguration. Require completeness.
    throw new Error(
      "Partial ACP credential configuration: set ALL of KONTROL_ACP_AGENT_SECRET, KONTROL_ACP_REVIEWER_SECRET, and KONTROL_ACP_ADAPTER_SECRET, or unset them all to use legacy KONTROL_ACP_SHARED_SECRET compatibility mode.",
    );
  }
}

/**
 * Peer listener configuration (M1). Parsed only when KONTROL_PEER_ENABLED=1;
 * otherwise the feature is completely invisible and startup is unchanged.
 * Every ambiguity is rejected at startup: missing port/credential file,
 * wildcard binds, port collision with the main listener, an empty peer
 * allowlist, or granted roots outside the configured allowed roots.
 */
function parsePeerConfig(
  env: NodeJS.ProcessEnv,
  allowedRoots: string[],
  mainPort: number,
): PeerServerConfig | undefined {
  if (!parseBoolean(env.KONTROL_PEER_ENABLED)) return undefined;

  const bindHost = env.KONTROL_PEER_BIND_HOST?.trim() || "127.0.0.1";
  if (bindHost === "0.0.0.0" || bindHost === "::" || bindHost === "*" || bindHost === "0::") {
    throw new Error(
      `KONTROL_PEER_BIND_HOST=${bindHost} is a wildcard bind and is rejected. Bind a specific local or tailnet interface (for example a 100.x tailnet address) and put an explicitly protected HTTPS front end in front if remote exposure is required.`,
    );
  }

  if (!env.KONTROL_PEER_PORT) {
    throw new Error("KONTROL_PEER_PORT is required when KONTROL_PEER_ENABLED=1.");
  }
  const port = parsePositiveInteger(env.KONTROL_PEER_PORT, 0, "KONTROL_PEER_PORT");
  if (port === mainPort) {
    throw new Error(`KONTROL_PEER_PORT=${port} must differ from the main server port (${mainPort}).`);
  }

  const credentialFileRaw = env.KONTROL_PEER_CREDENTIAL_FILE?.trim();
  if (!credentialFileRaw) {
    throw new Error("KONTROL_PEER_CREDENTIAL_FILE is required when KONTROL_PEER_ENABLED=1.");
  }
  const credentialFile = resolve(expandHomePath(credentialFileRaw));
  // Fail fast at startup: malformed registries and group/other-readable
  // credential files are refused before any listener exists.
  const { peers } = loadPeerCredentialFile(credentialFile);
  if (peers.length === 0) {
    throw new Error(`Peer credential registry ${credentialFile} contains no peers; refusing to start a peer listener with an empty allowlist.`);
  }
  const allowedPeers = peers.map((peer) => {
    const grantedRoots = peer.grantedRoots.map((root) => resolve(expandHomePath(root)));
    for (const root of grantedRoots) {
      if (!allowedRoots.some((allowed) => isPathInsideRoot(root, allowed))) {
        throw new Error(
          `Peer "${peer.id}" grantedRoot ${root} is outside every configured allowed root; peer granted roots must be a subset of KONTROL_ALLOWED_ROOTS.`,
        );
      }
    }
    return { ...peer, grantedRoots };
  });

  return {
    enabled: true,
    bindHost,
    port,
    credentialFile,
    maxActiveSessions: parsePositiveInteger(env.KONTROL_PEER_MAX_ACTIVE_SESSIONS, 8, "KONTROL_PEER_MAX_ACTIVE_SESSIONS"),
    maxClaimedJobs: parsePositiveInteger(env.KONTROL_PEER_MAX_CLAIMED_JOBS, 8, "KONTROL_PEER_MAX_CLAIMED_JOBS"),
    requestBytesLimit: parsePositiveInteger(env.KONTROL_PEER_REQUEST_BYTES_LIMIT, 1024 * 1024, "KONTROL_PEER_REQUEST_BYTES_LIMIT"),
    allowedPeers,
  };
}

/**
 * Public OAuth MCP listener configuration (P0-02, K-WAKE-INGRESS-001). Parsed
 * only when KONTROL_PUBLIC_MCP_ENABLED is "1"/"true"; otherwise the field stays
 * undefined and startup is unchanged (no app, no listener, no behavior).
 * Coexists with both authMode=oauth and authMode=tunnel (the owner loopback
 * tunnel listener stays strictly separate from public OAuth ingress).
 * Ambiguity fails fast at load with the stable "public_mcp_invalid: " prefix:
 * wildcard bind hosts, out-of-range ports, and port collision with the primary
 * listener.
 */
function parsePublicMcpConfig(env: NodeJS.ProcessEnv, ownerPort: number): ServerConfig["publicMcp"] {
  const enabled = env.KONTROL_PUBLIC_MCP_ENABLED?.trim().toLowerCase();
  if (enabled !== "1" && enabled !== "true") return undefined;

  const PREFIX = "public_mcp_invalid: ";
  const bindHost = env.KONTROL_PUBLIC_MCP_BIND_HOST?.trim() || "127.0.0.1";
  if (isUnspecifiedAddress(bindHost)) {
    throw new Error(
      `${PREFIX}KONTROL_PUBLIC_MCP_BIND_HOST=${bindHost} is a wildcard bind and is rejected. The public listener faces externally proxied traffic; bind a specific (normally loopback) interface and let the ingress front end terminate public exposure.`,
    );
  }
  // Prefixed inline port parse (P2-3): every public-listener rejection carries
  // the stable prefix, including parse failures from parsePositiveInteger.
  let port: number;
  try {
    port = parsePositiveInteger(env.KONTROL_PUBLIC_MCP_PORT, 7678, "KONTROL_PUBLIC_MCP_PORT");
  } catch (error) {
    throw new Error(`${PREFIX}${error instanceof Error ? error.message : String(error)}`);
  }
  if (port < 1 || port > 65535) {
    throw new Error(`${PREFIX}KONTROL_PUBLIC_MCP_PORT=${port} is outside the valid port range 1-65535.`);
  }
  if (ownerPort > 0 && port === ownerPort) {
    throw new Error(
      `${PREFIX}KONTROL_PUBLIC_MCP_PORT=${port} conflicts with primary listener PORT=${ownerPort}; public OAuth ingress must bind a distinct port.`,
    );
  }
  const parseEdgeCap = (name: string, fallback: number): number => {
    try {
      return parsePositiveInteger(env[name], fallback, name);
    } catch (error) {
      throw new Error(PREFIX + (error instanceof Error ? error.message : String(error)));
    }
  };
  const edgeOAuthSurfaceMaxPerMinute = parseEdgeCap("KONTROL_PUBLIC_MCP_EDGE_OAUTH_MAX_PER_MINUTE", 60);
  const edgeMcpMaxPerMinute = parseEdgeCap("KONTROL_PUBLIC_MCP_EDGE_MCP_MAX_PER_MINUTE", 240);
  const edgeAuthorizeMaxAttemptsPerWindow = parseEdgeCap("KONTROL_PUBLIC_MCP_EDGE_AUTHORIZE_ATTEMPTS", 20);
  // Upper bound: the throttle guarantee (one IP cannot spend half of the
  // provider 50-failure global brute-force ceiling) only holds while the
  // per-IP attempt budget stays below half that ceiling. A higher operator
  // value would silently re-open the single-IP global-lockout path.
  const EDGE_AUTHORIZE_ATTEMPT_CAP_CEILING = 25;
  if (edgeAuthorizeMaxAttemptsPerWindow > EDGE_AUTHORIZE_ATTEMPT_CAP_CEILING) {
    const shown = String(edgeAuthorizeMaxAttemptsPerWindow);
    const max = String(EDGE_AUTHORIZE_ATTEMPT_CAP_CEILING);
    const msg = "KONTROL_PUBLIC_MCP_EDGE_AUTHORIZE_ATTEMPTS=" + shown
      + " exceeds the maximum of " + max
      + ": the per-IP authorize-attempt budget must stay well below the provider global failure ceiling of 50 (the enforced bound admits at most cap+1 attempts per 5-minute span).";
    throw new Error(PREFIX + msg);
  }
  return { enabled: true, port, bindHost, edgeOAuthSurfaceMaxPerMinute, edgeMcpMaxPerMinute, edgeAuthorizeMaxAttemptsPerWindow };
}

/**
 * Resolve configured WebUI return-path identity using strict precedence:
 *   provider-specific override -> global default -> undefined.
 */
export function resolveConfiguredWebUiReturnPath(
  config: Pick<ServerConfig, "webuiReturnPaths" | "webuiReturnPathPrincipalId" | "webuiConnectorIdentity">,
  provider?: string,
): { authenticatedPrincipalId?: string; connectorIdentity?: string } {
  const normalizedProvider = provider?.trim().toLowerCase() || "chatgpt";
  const perProvider = config.webuiReturnPaths?.[normalizedProvider];
  return {
    authenticatedPrincipalId: perProvider?.authenticatedPrincipalId?.trim()
      || config.webuiReturnPathPrincipalId?.trim()
      || undefined,
    connectorIdentity: perProvider?.connectorIdentity?.trim()
      || config.webuiConnectorIdentity?.trim()
      || undefined,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const files = loadKontrolFiles(env);
  validateAcpSecrets(env);
  const host = env.HOST ?? files.config.host ?? "127.0.0.1";
  const port = parsePort(env.PORT ?? files.config.port);
  const toolMode = parseToolMode(env);
  const publicBaseUrl = parsePublicBaseUrl(
    env.KONTROL_PUBLIC_BASE_URL ?? files.config.publicBaseUrl ?? localPublicBaseUrl(host, port),
  );
  const authMode = parseAuthMode(env.KONTROL_AUTH_MODE ?? files.config.authMode);

  if (authMode === "tunnel" && !isLoopbackHost(host)) {
    throw new Error(
      `KONTROL_AUTH_MODE=tunnel requires HOST to bind a loopback address (127.0.0.1, ::1, or localhost), but HOST=${host}. Tunnel mode disables Kontrol's OAuth gate and must only be reachable through the OpenAI Secure MCP Tunnel on a loopback interface.`,
    );
  }

  // P0-02 & K-WAKE-INGRESS-001: parsed immediately after authMode so a
  // public-listener misconfig (wildcard bind, port collision) fails before any
  // other validation with the stable "public_mcp_invalid: " prefix.
  const publicMcp = parsePublicMcpConfig(env, port);

  const policy = loadPolicyConfig(env);
  const allowedRoots = parseAllowedRoots(env.KONTROL_ALLOWED_ROOTS ?? files.config.allowedRoots);
  // Direct policy approvals exist independently from ACP. In tunnel mode the
  // only reviewer authority is the secret-backed tunnel assertion, so an
  // ask-capable policy without one can mint approval cards that no surface is
  // authorized to resolve — the model would block forever. Fail at startup
  // with the concrete fix, not at the first blocked tool call. This
  // requirement is independent of ACP: KONTROL_ACP_ENABLED=false changes
  // nothing about who can resolve an approval.
  const tunnelReviewerSecret = env.KONTROL_TUNNEL_REVIEWER_SECRET ?? env.KONTROL_ACP_REVIEWER_SECRET ?? files.auth.tunnelReviewerSecret;
  if (authMode === "tunnel" && policyCanAsk(policy) && !tunnelReviewerSecret) {
    throw new Error(
      "KONTROL_AUTH_MODE=tunnel with an ask-capable policy requires a reviewer credential. " +
        "Set KONTROL_TUNNEL_REVIEWER_SECRET (or the legacy KONTROL_ACP_REVIEWER_SECRET) so the tunnel can assert reviewer authority, " +
        "or set the policy to a non-interactive posture (KONTROL_POLICY_MODE=allow) if no approval decisions are wanted. " +
        "Without it, ask-gated tools create approvals that no reviewer surface can open or resolve.",
    );
  }

  const derivedAllowedHosts = [
    "localhost",
    "127.0.0.1",
    "::1",
    host,
    new URL(publicBaseUrl).hostname,
    ...(files.config.allowedHosts ?? []),
  ];

  // State-directory ownership (historical 2686c25d): profile/launcher
  // validation, non-production refusal of the legacy production dir, and
  // per-project hashed defaults for development/qualification. An explicit
  // KONTROL_STATE_DIR (or config file) keeps its exact location.
  const explicitStateDir = env.KONTROL_STATE_DIR ?? files.config.stateDir;
  const stateResolution = resolveStateDirectory({
    env,
    projectRoot: projectRootForModule(import.meta.url),
    configuredStateDir: explicitStateDir ? resolve(expandHomePath(explicitStateDir)) : undefined,
  });
  const stateAccess: StateOwnershipContext = {
    profile: stateResolution.profile,
    projectRoot: stateResolution.projectRoot,
    launcherContext: stateResolution.launcherContext,
  };

  const requiresOAuthCredentials = authMode === "oauth" || publicMcp?.enabled === true;

  const config: ServerConfig = {
    host,
    port,
    oauth: parseOAuthConfig(env, files.auth.ownerToken, requiresOAuthCredentials),
    allowedRoots: allowedRoots,
    allowedHosts: parseAllowedHosts(env.KONTROL_ALLOWED_HOSTS, derivedAllowedHosts),
    publicBaseUrl,
    authMode,
    // Kept for migration diagnostics only. The server never uses this value
    // to challenge /mcp in tunnel mode.
    tunnelToken: env.KONTROL_TUNNEL_TOKEN,
    // Tunnel mode has no bearer gate at the local hop. The tunnel-client
    // therefore carries an explicit reviewer assertion. A dedicated secret is
    // preferred; the ACP reviewer secret is the migration fallback.
    tunnelReviewerSecret,
    toolMode: parseToolMode(env),
    widgets: parseWidgetMode(env.KONTROL_WIDGETS),
    workspaceAppSmokeEnabled: env.KONTROL_DEV_WORKSPACE_APP_SMOKE === "1",
    stateDir: stateResolution.stateDir,
    stateAccess,
    worktreeRoot: resolve(expandHomePath(env.KONTROL_WORKTREE_ROOT ?? files.config.worktreeRoot ?? defaultWorktreeRoot())),
    managedWorktreeProjectLimit: parsePositiveInteger(env.KONTROL_MANAGED_WORKTREE_PROJECT_LIMIT, 8, "KONTROL_MANAGED_WORKTREE_PROJECT_LIMIT"),
    managedWorktreeGlobalLimit: parsePositiveInteger(env.KONTROL_MANAGED_WORKTREE_GLOBAL_LIMIT, 32, "KONTROL_MANAGED_WORKTREE_GLOBAL_LIMIT"),
    managedWorktreeRetentionMs: parsePositiveInteger(env.KONTROL_MANAGED_WORKTREE_RETENTION_MS, 7 * 24 * 60 * 60_000, "KONTROL_MANAGED_WORKTREE_RETENTION_MS"),
    goalsEnabled: env.KONTROL_GOALS === undefined
      ? (files.config.goalsEnabled ?? toolMode === "codex")
      : parseBoolean(env.KONTROL_GOALS),
    skillsEnabled: env.KONTROL_SKILLS === undefined ? true : parseBoolean(env.KONTROL_SKILLS),
    skillPaths: parsePathList(env.KONTROL_SKILL_PATHS),
    kontrolSkillsDir: kontrolSkillsDir(env),
    agentDir: resolve(expandHomePath(env.KONTROL_AGENT_DIR ?? files.config.agentDir ?? defaultAgentDir())),
    logging: parseLoggingConfig(env),
    acpEnabled: env.KONTROL_ACP_ENABLED === undefined ? true : parseBoolean(env.KONTROL_ACP_ENABLED),
    acpKnownAgents: parseAcpKnownAgents(env.KONTROL_ACP_AGENTS ?? files.config.acpKnownAgents),
    acpSharedSecret: env.KONTROL_ACP_SHARED_SECRET,
    /** Shared secret used by the coding agent (worker) for ACP registration/calls. */
    acpAgentSecret: env.KONTROL_ACP_AGENT_SECRET,
    /** Shared secret used by the reviewer (WebUI) for ACP calls. */
    acpReviewerSecret: env.KONTROL_ACP_REVIEWER_SECRET,
    webuiReviewerSecret: (() => {
      const raw = env.KONTROL_WEBUI_REVIEWER_SECRET ?? files.auth.webuiReviewerSecret;
      if (raw === undefined || raw === "") return undefined;
      if (/[\x00-\x1f\x7f\s]/.test(raw)) {
        throw new Error("KONTROL_WEBUI_REVIEWER_SECRET must not contain whitespace or control characters.");
      }
      if (raw.length < 32) {
        throw new Error("KONTROL_WEBUI_REVIEWER_SECRET must be at least 32 characters.");
      }
      const secretBuf = Buffer.from(raw, "utf8");
      const equalsSecret = (other: string | undefined): boolean => {
        if (!other) return false;
        const otherBuf = Buffer.from(other, "utf8");
        return otherBuf.length === secretBuf.length && timingSafeEqual(secretBuf, otherBuf);
      };
      if (equalsSecret(env.KONTROL_ACP_REVIEWER_SECRET)) {
        throw new Error("KONTROL_WEBUI_REVIEWER_SECRET must be distinct from KONTROL_ACP_REVIEWER_SECRET.");
      }
      if (equalsSecret(tunnelReviewerSecret)) {
        throw new Error("KONTROL_WEBUI_REVIEWER_SECRET must be distinct from KONTROL_TUNNEL_REVIEWER_SECRET.");
      }
      if (equalsSecret(env.KONTROL_ACP_AGENT_SECRET)) {
        throw new Error("KONTROL_WEBUI_REVIEWER_SECRET must be distinct from KONTROL_ACP_AGENT_SECRET.");
      }
      if (equalsSecret(env.KONTROL_ACP_SHARED_SECRET)) {
        throw new Error("KONTROL_WEBUI_REVIEWER_SECRET must be distinct from KONTROL_ACP_SHARED_SECRET.");
      }
      return raw;
    })(),
    webuiBrowserProfileId: env.KONTROL_WEBUI_BROWSER_PROFILE_ID?.trim() || files.config.webuiBrowserProfileId?.trim() || undefined,
    webuiSettlementMode: (() => {
      const raw = (env.KONTROL_WEBUI_SETTLEMENT_MODE ?? files.config.webuiSettlementMode ?? "").trim().toLowerCase();
      if (!raw) return undefined;
      if (raw === "reviewer_only" || raw === "delivery_scoped_client") return raw;
      throw new Error(`Invalid KONTROL_WEBUI_SETTLEMENT_MODE "${raw}": expected "reviewer_only" or "delivery_scoped_client".`);
    })(),
    webuiProvider: (env.KONTROL_WEBUI_PROVIDER ?? files.config.webuiProvider ?? "").trim().toLowerCase() || undefined,
    webuiReturnPathPrincipalId: (env.KONTROL_WEBUI_RETURN_PATH_PRINCIPAL_ID ?? files.config.webuiReturnPathPrincipalId ?? "").trim() || undefined,
    webuiConnectorIdentity: (env.KONTROL_WEBUI_CONNECTOR_IDENTITY ?? files.config.webuiConnectorIdentity ?? "").trim() || undefined,
    webuiReturnPaths: (() => {
      const merged: Record<string, WebUiProviderReturnPathConfig> = {};
      const fromFile = files.config.webuiReturnPaths;
      if (fromFile && typeof fromFile === "object") {
        for (const [k, v] of Object.entries(fromFile)) {
          const prov = k.trim().toLowerCase();
          if (!prov || !v || typeof v !== "object") continue;
          const principal = typeof v.authenticatedPrincipalId === "string" ? v.authenticatedPrincipalId.trim() || undefined : undefined;
          const connector = typeof v.connectorIdentity === "string" ? v.connectorIdentity.trim() || undefined : undefined;
          if (principal || connector) merged[prov] = { ...(principal ? { authenticatedPrincipalId: principal } : {}), ...(connector ? { connectorIdentity: connector } : {}) };
        }
      }
      const envJson = env.KONTROL_WEBUI_RETURN_PATHS_JSON?.trim();
      if (envJson) {
        const parsed = JSON.parse(envJson) as Record<string, WebUiProviderReturnPathConfig>;
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            const prov = k.trim().toLowerCase();
            if (!prov || !v || typeof v !== "object") continue;
            const principal = typeof v.authenticatedPrincipalId === "string" ? v.authenticatedPrincipalId.trim() || undefined : undefined;
            const connector = typeof v.connectorIdentity === "string" ? v.connectorIdentity.trim() || undefined : undefined;
            if (principal || connector) merged[prov] = { ...(principal ? { authenticatedPrincipalId: principal } : {}), ...(connector ? { connectorIdentity: connector } : {}) };
          }
        }
      }
      return Object.keys(merged).length > 0 ? merged : undefined;
    })(),
    clientConnectors: (() => {
      const rawList: Array<{ principalId?: unknown; connectorIdentity?: unknown; secret?: unknown; provider?: unknown }> = [];
      if (Array.isArray(files.auth.clientConnectors)) {
        rawList.push(...files.auth.clientConnectors);
      }
      const envConnectorsJson = env.KONTROL_CLIENT_CONNECTORS_JSON?.trim();
      if (envConnectorsJson) {
        const parsed = JSON.parse(envConnectorsJson);
        if (!Array.isArray(parsed)) {
          throw new Error("KONTROL_CLIENT_CONNECTORS_JSON must be a JSON array of client connector credentials.");
        }
        rawList.push(...parsed);
      }
      const singleSecret = env.KONTROL_CONNECTOR_TOKEN?.trim();
      if (singleSecret) {
        const principalId = env.KONTROL_CONNECTOR_PRINCIPAL_ID?.trim()
          || (env.KONTROL_WEBUI_RETURN_PATH_PRINCIPAL_ID ?? files.config.webuiReturnPathPrincipalId ?? "").trim()
          || "connector:default";
        const connectorIdentity = env.KONTROL_CONNECTOR_ID?.trim()
          || (env.KONTROL_WEBUI_CONNECTOR_IDENTITY ?? files.config.webuiConnectorIdentity ?? "").trim()
          || principalId;
        rawList.push({
          principalId,
          connectorIdentity,
          secret: singleSecret,
          provider: env.KONTROL_CONNECTOR_PROVIDER?.trim() || "*",
        });
      }
      if (rawList.length === 0) return undefined;
      const forbiddenSecrets = [
        env.KONTROL_ACP_REVIEWER_SECRET,
        tunnelReviewerSecret,
        env.KONTROL_ACP_AGENT_SECRET,
        env.KONTROL_ACP_SHARED_SECRET,
        env.KONTROL_WEBUI_REVIEWER_SECRET ?? files.auth.webuiReviewerSecret,
      ].filter((s): s is string => typeof s === "string" && s.length > 0);
      const validated: import("./user-config.js").KontrolClientConnectorCredential[] = [];
      for (const entry of rawList) {
        const principalId = typeof entry?.principalId === "string" ? entry.principalId.trim() : "";
        const connectorIdentity = typeof entry?.connectorIdentity === "string" ? entry.connectorIdentity.trim() : principalId;
        const secret = typeof entry?.secret === "string" ? entry.secret : "";
        const providerRaw = typeof entry?.provider === "string" ? entry.provider.trim().toLowerCase() : undefined;
        if (!principalId || !/^[A-Za-z0-9._:@/-]{1,128}$/.test(principalId)) {
          throw new Error(`Invalid client connector principalId "${principalId}".`);
        }
        if (principalId === "webui-reviewer" || principalId === "reviewer-token" || principalId === "tunnel-reviewer") {
          throw new Error(`Client connector principalId "${principalId}" cannot impersonate a privileged reviewer principal.`);
        }
        if (!connectorIdentity || !/^[A-Za-z0-9._:@/-]{1,128}$/.test(connectorIdentity)) {
          throw new Error(`Invalid client connector connectorIdentity "${connectorIdentity}".`);
        }
        if (/[\x00-\x1f\x7f\s]/.test(secret) || secret.length < 32) {
          throw new Error(`Client connector secret for "${principalId}" must be at least 32 characters without whitespace or control characters.`);
        }
        const secretBuf = Buffer.from(secret, "utf8");
        for (const forbiddenSecret of forbiddenSecrets) {
          const otherBuf = Buffer.from(forbiddenSecret, "utf8");
          if (otherBuf.length === secretBuf.length && timingSafeEqual(secretBuf, otherBuf)) {
            throw new Error(`Client connector secret for "${principalId}" must be distinct from reviewer/agent/webui-reviewer secrets.`);
          }
        }
        validated.push({
          principalId,
          connectorIdentity,
          secret,
          ...(providerRaw && providerRaw !== "*" ? { provider: providerRaw } : {}),
        });
      }
      return validated;
    })(),
    webuiExtraProtectedPaths: env.KONTROL_WEBUI_EXTRA_PROTECTED_PATHS
      ? env.KONTROL_WEBUI_EXTRA_PROTECTED_PATHS.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined,
    deploymentProfile: (() => {
      const raw = (env.KONTROL_DEPLOYMENT_PROFILE ?? "").trim().toLowerCase();
      if (!raw) {
        const decisionRaw = (env.KONTROL_SUPERVISOR_DECISION_MODE ?? files.config.supervisorDecisionMode ?? "deterministic").trim().toLowerCase();
        if (decisionRaw === "webui_guarded" || decisionRaw === "cloud_guarded") return "webui_supervised";
        const agents = parseAcpKnownAgents(env.KONTROL_ACP_AGENTS ?? files.config.acpKnownAgents);
        return agents.length > 0 ? "acp_enabled" : "workspace_only";
      }
      if (raw === "workspace_only" || raw === "acp_enabled" || raw === "webui_supervised") return raw;
      throw new Error(`Invalid KONTROL_DEPLOYMENT_PROFILE "${env.KONTROL_DEPLOYMENT_PROFILE}": expected "workspace_only", "acp_enabled", or "webui_supervised".`);
    })(),
    requiredCapabilities: (() => {
      const fromEnv = env.KONTROL_REQUIRED_CAPABILITIES?.trim();
      const raw = fromEnv
        ? fromEnv.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
        : Array.isArray(files.config.requiredCapabilities)
          ? files.config.requiredCapabilities.map((s) => String(s ?? "").trim().toLowerCase()).filter(Boolean)
          : [];
      return raw.length > 0 ? [...new Set(raw)] : undefined;
    })(),
    reviewBrowserChromePath: env.KONTROL_REVIEW_BROWSER_CHROME_PATH?.trim() || undefined,
    reviewBrowserAttachUserDataDir: env.KONTROL_REVIEW_BROWSER_ATTACH_USER_DATA_DIR?.trim()
      || files.config.reviewBrowserAttachUserDataDir?.trim()
      || undefined,
    // P0 #9: outbound adapter credential; falls back to the legacy shared
    // secret only for backward compatibility.
    acpAdapterSecret: env.KONTROL_ACP_ADAPTER_SECRET ?? env.KONTROL_ACP_SHARED_SECRET,
    readOnlyExecutionNetworkPolicy: parseReadOnlyExecutionNetworkPolicy(env.KONTROL_READ_ONLY_NETWORK_POLICY),
    policy,
    // P1 #50: Diagnostics secret — required for /diagnostics when set
    diagnosticsSecret: env.KONTROL_DIAGNOSTICS_SECRET,
    approvalPresentationEnforcement: !["off", "0", "false", "disabled"].includes((env.KONTROL_APPROVAL_PRESENTATION_ENFORCEMENT ?? "").trim().toLowerCase()),
    supervisorMaxInflight: parsePositiveInteger(env.KONTROL_SUPERVISOR_MAX_INFLIGHT, 4, "KONTROL_SUPERVISOR_MAX_INFLIGHT"),
    supervisorDecisionMode: (() => {
      const raw = (env.KONTROL_SUPERVISOR_DECISION_MODE ?? files.config.supervisorDecisionMode ?? "deterministic").trim().toLowerCase();
      if (raw === "deterministic") return "deterministic";
      if (raw === "webui_guarded" || raw === "cloud_guarded") return "webui_guarded";
      throw new Error(`Invalid KONTROL_SUPERVISOR_DECISION_MODE "${env.KONTROL_SUPERVISOR_DECISION_MODE}": expected "deterministic" or "webui_guarded".`);
    })(),
    supervisorModelMaxInputBytes: parsePositiveInteger(env.KONTROL_SUPERVISOR_MODEL_MAX_INPUT_BYTES, 120_000, "KONTROL_SUPERVISOR_MODEL_MAX_INPUT_BYTES"),
    supervisorWebUiTimeoutMs: parsePositiveInteger(env.KONTROL_SUPERVISOR_WEBUI_TIMEOUT_MS, 10 * 60_000, "KONTROL_SUPERVISOR_WEBUI_TIMEOUT_MS"),
    verifyMaxInflight: parsePositiveInteger(env.KONTROL_VERIFY_MAX_INFLIGHT, 3, "KONTROL_VERIFY_MAX_INFLIGHT"),
    verifySandbox: env.KONTROL_VERIFY_SANDBOX === "1" || env.KONTROL_VERIFY_SANDBOX === "true",
    // P0.3: deployment-identity-adjacent numeric knobs parsed once here.
    mcpMemoryBudgetBytes: (() => {
      const value = Number(env.KONTROL_MCP_MEMORY_BUDGET_BYTES);
      return Number.isFinite(value) && value > 0 ? value : undefined;
    })(),
    integrityTestDelayMs: (() => {
      const value = Number(env.KONTROL_INTEGRITY_TEST_DELAY_MS);
      return Number.isFinite(value) && value > 0 ? value : undefined;
    })(),
    acpDispatchTimeoutMs: (() => {
      const value = Number(env.KONTROL_ACP_DISPATCH_TIMEOUT_MS);
      return Number.isSafeInteger(value) && value > 0 ? value : undefined;
    })(),
    // P0.3: parsed at the config boundary only.
    verifySandboxExecutable: env.KONTROL_BWRAP?.trim() || undefined,
    childEnvironmentAllowlist: parseEnvironmentAllowlist(env.KONTROL_CHILD_ENV_ALLOWLIST),
    // P0.3: parsed once at the config boundary; never re-read downstream.
    expectedBuildId: env.KONTROL_BUILD_ID?.trim() || undefined,
    launchGenerationId: env.KONTROL_LAUNCH_GENERATION_ID?.trim() || undefined,
    // P0.5: fail closed by default; only an explicit operator opt-in permits
    // untracked mutation when the checkpoint backend is unavailable.
    allowUntrackedMutation: parseBoolean(env.KONTROL_ALLOW_UNTRACKED_MUTATION),
    // P1 #14: process-session resource controls, parsed/validated centrally.
    processMaxRunning: parseOptionalPositiveInteger(env.KONTROL_PROCESS_MAX_RUNNING, "KONTROL_PROCESS_MAX_RUNNING"),
    processMaxRunningPerOwner: parseOptionalPositiveInteger(env.KONTROL_PROCESS_MAX_RUNNING_PER_OWNER, "KONTROL_PROCESS_MAX_RUNNING_PER_OWNER"),
    processIdleTimeoutMs: parseOptionalPositiveInteger(env.KONTROL_PROCESS_IDLE_TIMEOUT_MS, "KONTROL_PROCESS_IDLE_TIMEOUT_MS"),
    processMaxRuntimeMs: parseOptionalPositiveInteger(env.KONTROL_PROCESS_MAX_RUNTIME_MS, "KONTROL_PROCESS_MAX_RUNTIME_MS"),
    processMaxBufferCharacters: parseOptionalPositiveInteger(env.KONTROL_PROCESS_BUFFER_CHARACTERS, "KONTROL_PROCESS_BUFFER_CHARACTERS"),
    processReaperIntervalMs: parseOptionalPositiveInteger(env.KONTROL_PROCESS_REAPER_INTERVAL_MS, "KONTROL_PROCESS_REAPER_INTERVAL_MS"),
    verifyToolchainPaths: parsePathList(env.KONTROL_VERIFY_TOOLCHAIN_PATHS),
    webhookEnabled: parseBoolean(env.KONTROL_WEBHOOKS),
    webhookAllowedHosts: parseStringList(env.KONTROL_WEBHOOK_ALLOWED_HOSTS, []),
    mcpMaxInflight: parsePositiveInteger(env.KONTROL_MCP_MAX_INFLIGHT, 32, "KONTROL_MCP_MAX_INFLIGHT"),
    mcpMaxInflightPerSession: parsePositiveInteger(env.KONTROL_MCP_MAX_INFLIGHT_PER_SESSION, 8, "KONTROL_MCP_MAX_INFLIGHT_PER_SESSION"),
    mcpMaxQueue: parsePositiveInteger(env.KONTROL_MCP_MAX_QUEUE, 128, "KONTROL_MCP_MAX_QUEUE"),
    mcpMaxQueuePerSession: parsePositiveInteger(env.KONTROL_MCP_MAX_QUEUE_PER_SESSION, 16, "KONTROL_MCP_MAX_QUEUE_PER_SESSION"),
    mcpMaxWaiters: parsePositiveInteger(env.KONTROL_MCP_MAX_WAITERS, 64, "KONTROL_MCP_MAX_WAITERS"),
    mcpMaxWaitersPerSession: parsePositiveInteger(env.KONTROL_MCP_MAX_WAITERS_PER_SESSION, 2, "KONTROL_MCP_MAX_WAITERS_PER_SESSION"),
    mcpMaxWaiterQueue: parsePositiveInteger(env.KONTROL_MCP_MAX_WAITER_QUEUE, 64, "KONTROL_MCP_MAX_WAITER_QUEUE"),
    mcpMaxResourceReads: parsePositiveInteger(env.KONTROL_MCP_MAX_RESOURCE_READS, 2, "KONTROL_MCP_MAX_RESOURCE_READS"),
    mcpMaxResourceReadsPerClient: parsePositiveInteger(env.KONTROL_MCP_MAX_RESOURCE_READS_PER_CLIENT, 1, "KONTROL_MCP_MAX_RESOURCE_READS_PER_CLIENT"),
    mcpMaxResourceReadQueue: parsePositiveInteger(env.KONTROL_MCP_MAX_RESOURCE_READ_QUEUE, 16, "KONTROL_MCP_MAX_RESOURCE_READ_QUEUE"),
    mcpSseHeartbeatMs: parsePositiveInteger(env.KONTROL_MCP_SSE_HEARTBEAT_MS, 15_000, "KONTROL_MCP_SSE_HEARTBEAT_MS"),
    mcpSseMaxStallMs: parsePositiveInteger(env.KONTROL_MCP_SSE_MAX_STALL_MS, 30_000, "KONTROL_MCP_SSE_MAX_STALL_MS"),
    mcpShutdownDrainMs: parsePositiveInteger(env.KONTROL_MCP_SHUTDOWN_DRAIN_MS, 30_000, "KONTROL_MCP_SHUTDOWN_DRAIN_MS"),
    mcpOperationCancelGraceMs: parsePositiveInteger(env.KONTROL_MCP_OPERATION_CANCEL_GRACE_MS, 5_000, "KONTROL_MCP_OPERATION_CANCEL_GRACE_MS"),
    mcpSessionReclaimGraceMs: parsePositiveInteger(env.KONTROL_MCP_SESSION_RECLAIM_GRACE_MS, 5 * 60_000, "KONTROL_MCP_SESSION_RECLAIM_GRACE_MS"),
    mcpAdmissionTimeoutMs: parsePositiveInteger(
      env.KONTROL_MCP_ADMISSION_TIMEOUT_MS ?? env.KONTROL_MCP_REQUEST_DEADLINE_MS,
      120_000,
      "KONTROL_MCP_ADMISSION_TIMEOUT_MS",
    ),
    mcpInteractiveAdmissionTimeoutMs: parsePositiveInteger(
      env.KONTROL_MCP_INTERACTIVE_ADMISSION_TIMEOUT_MS,
      8_000,
      "KONTROL_MCP_INTERACTIVE_ADMISSION_TIMEOUT_MS",
    ),
    mcpExecutionTimeoutMs: parsePositiveInteger(
      env.KONTROL_MCP_EXECUTION_TIMEOUT_MS,
      30 * 60_000,
      "KONTROL_MCP_EXECUTION_TIMEOUT_MS",
    ),
    maintenanceIntervalMs: parsePositiveInteger(
      env.KONTROL_MAINTENANCE_INTERVAL_MS,
      5 * 60_000,
      "KONTROL_MAINTENANCE_INTERVAL_MS",
    ),
    maintenanceBudgetMs: parsePositiveInteger(
      env.KONTROL_MAINTENANCE_BUDGET_MS,
      250,
      "KONTROL_MAINTENANCE_BUDGET_MS",
    ),
    telemetryIngressRetentionMs: parsePositiveInteger(
      env.KONTROL_TELEMETRY_INGRESS_RETENTION_MS,
      30 * 24 * 60 * 60_000,
      "KONTROL_TELEMETRY_INGRESS_RETENTION_MS",
    ),
    integrityIntervalMs: parsePositiveInteger(
      env.KONTROL_INTEGRITY_INTERVAL_MS,
      30 * 60_000,
      "KONTROL_INTEGRITY_INTERVAL_MS",
    ),
    integrityDeadlineMs: parsePositiveInteger(
      env.KONTROL_INTEGRITY_DEADLINE_MS,
      10_000,
      "KONTROL_INTEGRITY_DEADLINE_MS",
    ),
    // Approval calls are intentionally blocking. This is a stale-request
    // backstop, not a normal conversational timeout; the WebUI can still
    // approve a request many hours after it was created.
    policyApprovalTimeoutMs: parsePositiveInteger(
      env.KONTROL_POLICY_APPROVAL_TIMEOUT_MS,
      24 * 60 * 60_000,
      "KONTROL_POLICY_APPROVAL_TIMEOUT_MS",
    ),
    policyDirectApprovalReattachGraceMs: parsePositiveInteger(
      env.KONTROL_POLICY_DIRECT_REATTACH_GRACE_MS,
      DEFAULT_DIRECT_APPROVAL_REATTACH_GRACE_MS,
      "KONTROL_POLICY_DIRECT_REATTACH_GRACE_MS",
    ),
    policyDirectApprovalTtlMs: parsePositiveInteger(
      env.KONTROL_POLICY_DIRECT_APPROVAL_TTL_MS,
      10 * 60_000,
      "KONTROL_POLICY_DIRECT_APPROVAL_TTL_MS",
    ),
    // Keep the old field for callers compiled against the previous config
    // contract, but make the new name authoritative internally.
    mcpRequestDeadlineMs: parsePositiveInteger(
      env.KONTROL_MCP_ADMISSION_TIMEOUT_MS ?? env.KONTROL_MCP_REQUEST_DEADLINE_MS,
      120_000,
      "KONTROL_MCP_REQUEST_DEADLINE_MS",
    ),
    // Give a client time to finish model-side reasoning and issue its first
    // useful operation; cleanup remains bounded by admission caps.
    // MCP hosts commonly initialize, fetch the app template, and then pause
    // while the model decides what to do. Keep those provisional sessions
    // around long enough to survive that setup phase without making the
    // admission caps unbounded.
    mcpUnusedSessionIdleMs: parsePositiveInteger(env.KONTROL_MCP_UNUSED_SESSION_IDLE_MS, 10 * 60_000, "KONTROL_MCP_UNUSED_SESSION_IDLE_MS"),
    // One useful tool call does not prove that the model is finished. The
    // soft/hard caps handle pathological one-session-per-tool churn without
    // conflating separate transports.
    // A completed tool call is not evidence that the host is finished. Keep
    // active client transports for a day by default; the per-client/global
    // caps and memory-pressure reaper still bound retained state.
    mcpEphemeralSessionIdleMs: parsePositiveInteger(env.KONTROL_MCP_EPHEMERAL_SESSION_IDLE_MS, 24 * 60 * 60_000, "KONTROL_MCP_EPHEMERAL_SESSION_IDLE_MS"),
    mcpReusableSessionIdleMs: parsePositiveInteger(env.KONTROL_MCP_REUSABLE_SESSION_IDLE_MS, 24 * 60 * 60_000, "KONTROL_MCP_REUSABLE_SESSION_IDLE_MS"),
    mcpSessionReaperIntervalMs: parsePositiveInteger(env.KONTROL_MCP_SESSION_REAPER_INTERVAL_MS, 15_000, "KONTROL_MCP_SESSION_REAPER_INTERVAL_MS"),
    mcpLogicalContinuityRetentionMs: parsePositiveInteger(env.KONTROL_MCP_LOGICAL_CONTINUITY_RETENTION_MS, 72 * 60 * 60_000, "KONTROL_MCP_LOGICAL_CONTINUITY_RETENTION_MS"),
    mcpClientMetricsHistoryLimit: parsePositiveInteger(env.KONTROL_MCP_CLIENT_METRICS_HISTORY_LIMIT, 5_000, "KONTROL_MCP_CLIENT_METRICS_HISTORY_LIMIT"),
    mcpSessionMaxPerClient: parsePositiveInteger(env.KONTROL_MCP_SESSION_MAX_PER_CLIENT, 20, "KONTROL_MCP_SESSION_MAX_PER_CLIENT"),
    // K-REV-019: deterministic admission barrier — 0 in production.
    mcpAdmissionDelayMs: parsePositiveInteger(env.KONTROL_MCP_ADMISSION_DELAY_MS, 0, "KONTROL_MCP_ADMISSION_DELAY_MS") || 0,
    mcpSessionSoftCap: parsePositiveInteger(env.KONTROL_MCP_SESSION_SOFT_CAP, 150, "KONTROL_MCP_SESSION_SOFT_CAP"),
    mcpSessionHardCap: parsePositiveInteger(env.KONTROL_MCP_SESSION_HARD_CAP, 200, "KONTROL_MCP_SESSION_HARD_CAP"),
    mcpToolCatalogAckRequired: parseBoolean(env.KONTROL_MCP_REQUIRE_TOOL_CATALOG_ACK),
    fsSnapshot: parseFsSnapshotConfig(env),
    peer: parsePeerConfig(env, allowedRoots, port),
    publicMcp,
  };
  const mcpConfig = config;

  // P1 #15: relational validation. Individually-valid values can combine into
  // configurations where tools are permanently unadmittable or reaper timers
  // are meaningless — fail at startup with concrete messages instead.
  const MAX_ADMISSION_WEIGHT = 4; // heavy diff / mission verification (server.mcpAdmissionWeight)
  if (mcpConfig.mcpMaxInflight < MAX_ADMISSION_WEIGHT) {
    throw new Error(`KONTROL_MCP_MAX_INFLIGHT=${mcpConfig.mcpMaxInflight} is below the maximum single-request admission weight (${MAX_ADMISSION_WEIGHT}); heavy tools would never be admittable.`);
  }
  if (mcpConfig.mcpMaxInflightPerSession < MAX_ADMISSION_WEIGHT) {
    throw new Error(`KONTROL_MCP_MAX_INFLIGHT_PER_SESSION=${mcpConfig.mcpMaxInflightPerSession} is below the maximum single-request admission weight (${MAX_ADMISSION_WEIGHT}); heavy tools would be permanently blocked per session.`);
  }
  if (mcpConfig.mcpMaxWaitersPerSession > mcpConfig.mcpMaxWaiters) {
    throw new Error(`KONTROL_MCP_MAX_WAITERS_PER_SESSION=${mcpConfig.mcpMaxWaitersPerSession} must not exceed KONTROL_MCP_MAX_WAITERS=${mcpConfig.mcpMaxWaiters}.`);
  }
  if (mcpConfig.mcpSessionSoftCap > mcpConfig.mcpSessionHardCap) {
    throw new Error(`KONTROL_MCP_SESSION_SOFT_CAP=${mcpConfig.mcpSessionSoftCap} must not exceed KONTROL_MCP_SESSION_HARD_CAP=${mcpConfig.mcpSessionHardCap}.`);
  }
  if (mcpConfig.mcpSessionMaxPerClient > mcpConfig.mcpSessionHardCap) {
    throw new Error(`KONTROL_MCP_SESSION_MAX_PER_CLIENT=${mcpConfig.mcpSessionMaxPerClient} must not exceed KONTROL_MCP_SESSION_HARD_CAP=${mcpConfig.mcpSessionHardCap}.`);
  }
  if (mcpConfig.mcpSessionReaperIntervalMs > mcpConfig.mcpUnusedSessionIdleMs) {
    throw new Error(`KONTROL_MCP_SESSION_REAPER_INTERVAL_MS=${mcpConfig.mcpSessionReaperIntervalMs} should not exceed the shortest idle TTL (KONTROL_MCP_UNUSED_SESSION_IDLE_MS=${mcpConfig.mcpUnusedSessionIdleMs}); idle sessions would linger a full extra interval.`);
  }

  // PR-A: parse ingress profiles once at startup (undefined when unset) and
  // validate them against the deployment context. No listener wiring yet.
  const ingress = parseIngressProfilesEnv(env.KONTROL_INGRESS_PROFILES);
  if (ingress) {
    validateIngressProfiles(ingress.profiles, {
      authMode,
      peerEnabled: config.peer !== undefined,
      hasPeerCredentials: config.peer !== undefined,
      publicBaseUrl,
    });
  }
  return { ...config, ingress };
}


function parsePublicBaseUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`KONTROL_PUBLIC_BASE_URL is not a valid URL: ${value}`);
  }
  // Deployment contract (P1 #7): the public base URL is embedded in OAuth
  // redirects and issuer metadata, so it must be an origin we actually serve.
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`KONTROL_PUBLIC_BASE_URL must use http or https (got "${parsed.protocol}")`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("KONTROL_PUBLIC_BASE_URL must not contain username/password components");
  }
  if (parsed.hash) {
    throw new Error("KONTROL_PUBLIC_BASE_URL must not contain a fragment");
  }
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/$/, "");
}

function localPublicBaseUrl(host: string, port: number): string {
  const publicHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const formattedHost = publicHost.includes(":") && !publicHost.startsWith("[")
    ? `[${publicHost}]`
    : publicHost;
  return `http://${formattedHost}:${port}`;
}
