/**
 * MCP session-state types, logical-client identity derivation, and HTTP body
 * gates for the MCP/ACP hops. Extracted verbatim from src/server.ts (P1.2).
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContinuationDispatcher } from "../acp-bridge.js";
import type { ServerConfig } from "../config.js";
import type { SingleUserOAuthProvider } from "../oauth-provider.js";
import { constantTimeStringEqual } from "../mcp/workspace-server.js";
import { sessionIdPrefix } from "../logger.js";
import type { Express, NextFunction, Request, Response } from "express";

export function resolveMcpMemoryBudget(explicitBytes?: number): number {
  // P0.3: explicit config override first; no ambient process.env read here.
  if (explicitBytes !== undefined && explicitBytes > 0) return explicitBytes;
  try {
    const cgroupLimit = Number(readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim());
    if (Number.isFinite(cgroupLimit) && cgroupLimit > 0) return cgroupLimit;
  } catch {
    // Not a cgroup-v2 container — fall through to total memory.
  }
  try {
    return os.totalmem();
  } catch {
    return 2_000_000_000;
  }
}

/**
 * K-REV-020: one live authority surface. Created at admission with the exact
 * admitting credential; removed at teardown. Revocation matching walks these
 * entries — per-surface scopes and expiry, not session-level aggregates.
 */
export interface ActiveAuthoritySurface {
  surfaceId: string;
  sessionId: string;
  principalId?: string;
  /** Canonical sha256 fingerprint (raw bearer never stored). */
  credentialFingerprint: string;
  /** Effective scopes granted to THIS surface's credential. */
  grantedScopes: readonly string[];
  /** Epoch seconds; undefined when the credential does not expire. */
  expiresAt?: number;
  authorityGeneration?: number;
  kind: "initialize" | "get_sse" | "post" | "waiter";
  admittedAt: number;
}

export interface McpSessionState {
  sessionId: string;
  sessionLabel: string;
  logicalClientId: string;
  identitySource: "instance_header" | "conversation" | "oauth" | "client_info_fallback" | "peer" | "enrollment";
  authenticatedRole: "worker" | "reviewer" | "client" | "peer";
  /** Stable authenticated principal used to namespace durable owner identity. */
  authenticatedPrincipalId?: string;
  authSource: "oauth" | "connector_token" | "reviewer_token" | "webui_reviewer_token" | "external_reviewer_token" | "worker_token" | "tunnel_reviewer" | "peer_token" | "anonymous";
  /** Trusted WebUI host/provider scope for authenticated WebUI sessions (e.g. "chatgpt", "gemini"). */
  webuiProvider?: string;
  /** Canonical authenticated connector identity derived from existing connection auth metadata. */
  connectorIdentity?: string;
  /** Bound external reviewer enrollment identity & generations (K20 Phase D). */
  externalEnrollmentId?: string;
  externalEnrollmentGeneration?: number;
  externalCredentialGeneration?: number;
  /** K-REV-028A: rotation fence captured at session initialization. */
  continuityCredentialGeneration?: number;
  /** Negotiated MCP clientInfo captured during initialize (K20 Phase D). */
  negotiatedClientInfo?: { name?: string; version?: string };
  /**
   * Listener that created this session; sessions never migrate between
   * listeners. REQUIRED (P2-1): the fence in mcp-http.ts compares
   * unconditionally, so an absent kind can never fail open.
   */
  listenerKind: "owner" | "peer" | "owner_public";
  /** Monotonic peer authorization revision when this session initialized. */
  peerAuthorizationRevision?: number;
  /** Grant hash binding peer MCP sessions to their initialized grant set. */
  peerAuthorizationHash?: string;
  conversationId?: string;
  trustedOwnerContextId?: string;
  approvalCorrelationId?: string;
  /** Durable work session that authenticated this worker transport, if any. */
  workSessionId?: string;
  /** Bound worker-attempt authority captured at session initialization (never stores raw signed token). */
  workerSessionBinding?: {
    workSessionId: string;
    workspaceSessionId?: string;
    runId?: string;
    attemptNumber?: number;
    agentId?: string;
    dispatchIdempotencyKey?: string;
    executionIdentitySha256?: string;
    workspaceLeaseNonce?: string;
  };
  createdAt: number;
  /** Any request/stream activity, including protocol heartbeats and SSE. */
  lastTransportActivityAt: number;
  /** Meaningful MCP application traffic used by idle policy. */
  lastApplicationActivityAt: number;
  inFlightRequests: number;
  requestCount: number;
  notificationCount: number;
  toolCallCount: number;
  resourceReadCount: number;
  activeLongPollCount: number;
  activeSseStreams: number;
  /** A live GET SSE channel is attached; otherwise this is an idle retained session. */
  transportAttached: boolean;
  /**
   * A standalone GET SSE channel is established and can carry server-initiated
   * notifications. Set once the transport has written its SSE headers, which
   * happens after the SDK registers the standalone stream, and cleared as soon
   * as that stream ends.
   */
  standaloneSseEstablished?: boolean;
  /**
   * Monotonic identity of the current delivery surface. A send that resolves
   * after the surface changed was recorded against a channel that no longer
   * exists, so its success is discarded instead of marking the channel sent.
   */
  deliveryGeneration?: number;
  activePolicyWaiters: number;
  /**
   * Revocable OAuth authority bound to this session (K-REV-002): the
   * server-authenticated OAuth client identity and the scope ceiling the
   * session was admitted under. Non-secret identifiers only — never the raw
   * bearer token. `null` scopes means admitted before any narrowing; a later
   * restrictive ceiling change must still invalidate.
   */
  revocableAuthority?: {
    oauthClientId?: string;
    /** sha256 of the admitting access token (raw bearer never stored). */
    accessTokenSha256?: string;
    oauthScopes?: string[] | null;
    externalEnrollmentId?: string;
    externalCredentialGeneration?: number;
  };
  /**
   * K-REV-020: per-surface authority registry. One entry per live authority
   * surface (in-flight request, GET SSE stream, streaming POST, waiter),
   * carrying the exact credential, effective scopes, expiry, and surface
   * kind. Revocation matching evaluates THIS registry, so a revoked
   * credential terminates exactly the surfaces it admitted; sibling
   * credentials and still-authorized surfaces survive. Raw bearer tokens are
   * never stored — canonical sha256 fingerprints only. Keyed by
   * server-generated surfaceId; bounded by concurrent-surface limits.
   */
  activeAuthoritySurfaces: Map<string, ActiveAuthoritySurface>;
  closing: boolean;
  closed: boolean;
  endRecorded: boolean;
  durableWorkerSession: boolean;
  lastRpcMethod?: string;
  lastToolName?: string;
  toolSurfaceVersion?: string;
  toolCatalogHandshake?: {
    status: "pending" | "accepted" | "rejected";
    acknowledgementCoverage?: "full_confirmed" | "capped_prefix_confirmed" | "invalid_or_stale";
    partialQualified?: boolean;
    qualifiedWorkflowProfiles?: string[];
    provider?: string;
    captureId?: string;
    evidenceId?: string;
    serverCatalogSha256?: string;
    hostCatalogSha256?: string;
    toolCount?: number;
    acceptedAt?: string;
    reason?: string;
  };
  /** Standards-compatible MCP tools/list discovery receipt (distinct from host catalog-ack acceptance). */
  toolCatalogDiscovery?: {
    status: "discovered_current";
    provider?: string;
    serverVersion: string;
    serverCatalogSha256: string;
    toolCount: number;
    requiredProtocolToolsPresent: boolean;
    supportedProtocols?: string[];
    observedAt: string;
    observedAtMs: number;
  };
  catalogRefresh?: {
    initializedPulseAttempted: boolean;
    getStreamPulseAttempted: boolean;
    /** Pulses deferred because no standalone GET SSE channel could carry them. */
    deferredNoStreamAttempts: number;
    /** Sends that resolved after the delivery surface that carried them ended. */
    staleDeliveries: number;
    toolListRefreshSent: boolean;
    resourceListRefreshSent: boolean;
    toolListRefreshAttempts: number;
    resourceListRefreshAttempts: number;
    toolListRefreshSuccesses: number;
    resourceListRefreshSuccesses: number;
    toolListRefreshFailures: number;
    resourceListRefreshFailures: number;
    toolListRefreshLastAttemptMs?: number;
    resourceListRefreshLastAttemptMs?: number;
    toolListRefreshInFlight: boolean;
    resourceListRefreshInFlight: boolean;
    lastAttemptAt?: string;
  };
  /** Durable reason for the last transport termination decision. */
  terminationReason?: string;
}

export interface McpPolicyWaiter {
  id: string;
  approvalId: string;
  waiterKey: string;
  principalId: string;
  workspaceId: string;
  workSessionId?: string;
  tool: string;
  mcpSessionId?: string;
  mcpRequestId?: string;
  startedAt: number;
  signal: AbortSignal;
  cancel: () => void;
}

export type McpSessionWindowKind = "created" | "closed" | "expired" | "tool";

export interface McpSessionClientMetrics {
  sessionsCreated: number;
  currentSessions: number;
  sessionsClosed: number;
  sessionsExpired: number;
  zeroToolSessions: number;
  singleToolSessions: number;
  multiToolSessions: number;
  totalToolCalls: number;
  totalLifetimeMs: number;
  oldestIdleMs: number;
  completedSessions: number;
  lastSeenAt: number;
}

export interface McpSessionClientTotals {
  sessionsCreated: number;
  sessionsClosed: number;
  sessionsExpired: number;
  zeroToolSessions: number;
  singleToolSessions: number;
  multiToolSessions: number;
  totalToolCalls: number;
  totalLifetimeMs: number;
  completedSessions: number;
}

export interface McpSessionMetrics {
  created: number;
  evicted: number;
  closed: number;
  expired: number;
  inFlight: number;
  clients: Map<string, McpSessionClientMetrics>;
  retiredClientTotals: McpSessionClientTotals;
  retiredClientCount: number;
  retainedHistoricalClientCount: number;
  windowEvents: Array<{ at: number; kind: McpSessionWindowKind }>;
  completedToolCounts: number[];
  terminationReasons: Map<string, number>;
  /**
   * K-REV-022 (B4): structured termination lifecycle counters.
   * authorityInvalidated: committed (session removed from maps).
   * closing / closed: transport.close() invoked / completed without error.
   * closureFailed: close retry budget exhausted — authority fencing holds,
   * physical channel may linger. Bounded recovery attempts recorded too.
   */
  terminationStates: {
    authorityInvalidated: number;
    closing: number;
    closed: number;
    closureFailed: number;
    closeRetries: number;
  };
}

export interface McpTimingSample {
  at: number;
  admissionClass: "execution" | "waiter" | "stream";
  admissionWaitMs: number;
  serverCreateMs: number;
  transportConnectMs: number;
  handlerMs: number;
  totalMs: number;
}

export interface PhaseTimingSample {
  at: number;
  phase: string;
  durationMs: number;
}

export interface WorkspaceAppResourceMetrics {
  currentHashed: number;
  previousHashed: number;
  staleHashMisses: number;
  openAiCompatibility: number;
  legacyKontrol: number;
  devDesktopMigration: number;
  servedTotal: number;
  lastDurationMs: number;
  maxDurationMs: number;
  /** P0 resource admission: reads rejected because the resource pool or its
   * per-client cap was exhausted. */
  admissionRejections: number;
  /** Resource preparation failures, separate from admission rejection. */
  serializationFailures: number;
  compressionFailures: number;
  transmissionFailures: number;
  /** Currently in-flight admitted resource reads (peak-sampled max). */
  active: number;
  maxActive: number;
  /** P1 perf: actual wire bytes of the last served resource (post-encoding). */
  lastWireBytes: number;
  /** Event-loop delay samples around widget resource delivery. */
  lastEventLoopDelayMs: number;
  maxEventLoopDelayMs: number;
  /** Bounded static resource cache accounting. */
  cacheEntries: number;
  cacheBytes: number;
  maxCacheEntries: number;
  maxCacheBytes: number;
  initialBuildDurationMs: number;
  lastSerializationDurationMs: number;
  maxSerializationDurationMs: number;
}

/** Explicit route-level HTTP body caps. These are deliberately finite: MCP
 * writes/patches need more than Express's default 100 KB, while ACP events
 * must remain smaller than the final-result protocol budget plus envelope. */
export const MCP_HTTP_BODY_LIMIT_BYTES = 8 * 1024 * 1024;
export const ACP_HTTP_BODY_LIMIT_BYTES = 4 * 1024 * 1024;

export function rejectOversizedBody(limitBytes: number, protocol: "mcp" | "acp" | "peer") {
  return (req: Request, res: Response, next: NextFunction): void => {
    const rawLength = req.header("content-length");
    const contentLength = rawLength === undefined ? undefined : Number(rawLength);
    if (contentLength !== undefined && (!Number.isSafeInteger(contentLength) || contentLength < 0)) {
      if (protocol === "mcp") sendJsonRpcError(res, 400, -32700, "Invalid Content-Length");
      else res.status(400).json({ error: { code: "invalid_request", message: "Invalid Content-Length" } });
      return;
    }
    if (contentLength !== undefined && contentLength > limitBytes) {
      res.setHeader("Connection", "close");
      if (protocol === "mcp") sendJsonRpcError(res, 413, -32013, `Request body exceeds ${limitBytes} bytes`);
      else res.status(413).json({ error: { code: "request_too_large", message: `Request body exceeds ${limitBytes} bytes` } });
      return;
    }
    next();
  };
}

export function authenticatedAcpBodyGate(config: ServerConfig) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const presented = req.headers.authorization ?? "";
    // Timing-safe comparison for every configured role secret. First-match
    // wins, so secrets must be distinct (enforced by config validation).
    const matches =
      (config.acpAgentSecret && constantTimeStringEqual(presented, `Bearer ${config.acpAgentSecret}`)) ||
      (config.acpReviewerSecret && constantTimeStringEqual(presented, `Bearer ${config.acpReviewerSecret}`)) ||
      (config.acpSharedSecret && constantTimeStringEqual(presented, `Bearer ${config.acpSharedSecret}`));
    if (!matches) {
      res.status(401).json({ error: { code: "unauthorized", message: "Missing or invalid authorization" } });
      return;
    }
    next();
  };
}

export interface RunningServer {
  app: Express;
  /**
   * Optional peer-facing app (KONTROL_PEER_ENABLED=1). It is bound as a second
   * listener under the same runtime lock and shares every manager/DB handle;
   * shutdown must close it alongside the owner listener.
   */
  peerApp?: Express;
  /**
   * Optional public OAuth MCP app (KONTROL_PUBLIC_MCP_ENABLED=1, oauth mode
   * only). Bound as a third listener under the same runtime lock; shares
   * every manager/DB handle; shutdown must close it alongside the owner and
   * peer listeners.
   */
  publicApp?: Express;
  config: ServerConfig;
  /**
   * K-REV-014: canonical OAuth authority for this instance (undefined when
   * OAuth is disabled). Test fixtures invoke revokeClient here — the same
   * authority production admin paths use — never a token-revocation
   * substitution.
   */
  oauthProvider?: SingleUserOAuthProvider | null;
  qualificationReceipts: import("../qualification/runtime-receipts.js").RuntimeQualificationReceiptStore;
  runtimeQualificationAuthority: import("../qualification/runtime-receipts.js").RuntimeQualificationAuthorityContext;
  dispatcher?: ContinuationDispatcher;
  close(): Promise<void>;
  drain(): Promise<void>;
}

const SAFE_CLIENT_INSTANCE_RE = /^[A-Za-z0-9._:@/-]{1,200}$/;

/**
 * Single canonical normalizer for `x-kontrol-client-instance` shared by
 * stateful `logicalClientIdentity()` and stateless modern MCP handlers.
 * Strips control characters, enforces a 200-char bound, and hashes arbitrary
 * non-identifier text into an opaque SHA-256 token so every subsystem reasons
 * about the exact same client-instance identity.
 */
export function normalizeClientInstanceHeader(req: Request): string | undefined {
  const raw = req.header("x-kontrol-client-instance");
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim();
  if (!cleaned) return undefined;
  if (SAFE_CLIENT_INSTANCE_RE.test(cleaned)) {
    return cleaned;
  }
  return `sha256:${createHash("sha256").update(cleaned, "utf8").digest("hex")}`;
}

export function logicalClientIdentity(
  req: Request,
  connectionContext?: Pick<
    import("../mcp/connection-context.js").ConnectionContext,
    "authSource" | "externalEnrollmentId" | "externalEnrollmentGeneration" | "connectorIdentity" | "authenticatedPrincipalId"
  >,
): { id: string; source: McpSessionState["identitySource"] } {
  // Client-supplied conversation headers (`x-kontrol-conversation-id`,
  // `x-openai-conversation-id`) are attribution metadata only and NEVER
  // participate in logical ownership or authorization identity.
  if (req.peerPrincipal) {
    return { id: req.peerPrincipal.principalId, source: "peer" };
  }
  if (req.auth?.clientId) {
    return { id: `oauth:${req.auth.clientId}`, source: "oauth" };
  }
  const supplied = normalizeClientInstanceHeader(req);
  if (supplied) {
    return { id: `instance:${supplied}`, source: "instance_header" };
  }
  // K20 Phase D: For enrollment-authenticated sessions, derive logical identity
  // from the authenticated enrollment principal, generation, and connector
  // identity — NEVER from request-body clientInfo fallback!
  if (
    connectionContext?.authSource === "external_reviewer_token"
    && connectionContext.externalEnrollmentId
  ) {
    const gen = connectionContext.externalEnrollmentGeneration ?? 1;
    const connector = connectionContext.connectorIdentity?.trim() || "unknown";
    return {
      id: `enrollment:${connectionContext.externalEnrollmentId}:g${gen}:${connector}`,
      source: "enrollment",
    };
  }
  const clientInfo = (req.body as { params?: { clientInfo?: { name?: unknown; version?: unknown } } } | undefined)
    ?.params?.clientInfo;
  const name = typeof clientInfo?.name === "string" ? clientInfo.name : "unknown";
  const version = typeof clientInfo?.version === "string" ? clientInfo.version : "unknown";
  return { id: `mcp:${name.slice(0, 100)}@${version.slice(0, 100)}`, source: "client_info_fallback" };
}

export function logicalClientId(
  req: Request,
  connectionContext?: Pick<
    import("../mcp/connection-context.js").ConnectionContext,
    "authSource" | "externalEnrollmentId" | "externalEnrollmentGeneration" | "connectorIdentity" | "authenticatedPrincipalId"
  >,
): string {
  return logicalClientIdentity(req, connectionContext).id;
}

// MCP does not standardize a conversation identifier. If a trusted
// deployment forwards one, retain it for diagnostics/labeling only. Never use
// this value to pool transports or grant access; the MCP session ID remains the
// isolation boundary.
export function conversationId(req: Request): string | undefined {
  const value = req.header("x-kontrol-conversation-id")?.trim()
    || req.header("x-openai-conversation-id")?.trim();
  return value ? value.slice(0, 200) : undefined;
}

export function mcpSessionLabel(logicalClientIdValue: string, sessionId: string, conversationIdValue?: string): string {
  const owner = conversationIdValue ? `conversation:${conversationIdValue}` : logicalClientIdValue;
  return `${owner}/mcp:${sessionIdPrefix(sessionId)}`;
}

export function sendJsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
  id: unknown = null,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id,
  });
}

export function uiBuildDirectory(): string {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const localDirectory = join(moduleDirectory, "ui");
  return statSync(localDirectory, { throwIfNoEntry: false })?.isDirectory()
    ? localDirectory
    : join(process.cwd(), "dist", "ui");
}

export function setAssetHeaders(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
}
