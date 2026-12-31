import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { Socket } from "node:net";
import { createMcpHandler, InMemoryServerEventBus, isInitializeRequest, isLegacyRequest, checkResourceAllowed } from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport, toWebRequest } from "@modelcontextprotocol/node";
import type { ServerConfig } from "../config.js";
import {
  EXTERNAL_REVIEWER_TOKEN_PREFIX,
  ExternalReviewerEnrollmentStore,
} from "../reviewer-invocation/enrollment-store.js";
import {
  handleMcpRequestWithDeadline,
  mcpAdmissionWeight,
  McpAdmissionUnavailableError,
  mcpRequestHasExecutionDeadline,
  McpExecutionTimeoutError,
  type McpAdmission,
} from "./mcp-admission.js";
import {
  conversationId,
  logicalClientId,
  logicalClientIdentity,
  mcpSessionLabel,
  sendJsonRpcError,
  type McpPolicyWaiter,
  type McpSessionState,
} from "./mcp-session-state.js";
import type { McpSessionLifecycle } from "./mcp-session-lifecycle.js";
import type { ExpiredMcpOperationTracker } from "./mcp-expired-operations.js";
import { sendCatalogRefreshNotification } from "./catalog-refresh.js";
import type { McpOperationDiagnostics } from "./mcp-operation-diagnostics.js";
import type { McpQualificationEvidenceJournal } from "./mcp-qualification-evidence.js";
import type { McpPolicyWaiterRegistry } from "./policy-waiters.js";
import type { LogicalContinuityIndex } from "../mcp-logical-continuity.js";
import { startMcpSseHeartbeat } from "./mcp-sse-heartbeat.js";
import { logEvent, requestPath, sessionIdPrefix } from "../logger.js";
import { verifyWorkerToken, type WorkerTokenClaims } from "../acp-worker-token.mjs";
import { verifyWorkerControlClaims } from "../worker-control-credential.js";
import { verifyExecutionIdentity } from "../review-thread/worker-execution-identity.js";
import { exchangeAgentPtyReviewCredential } from "../agent-pty-review-credential.js";
import {
  constantTimeStringEqual,
  createMcpServer,
  requestLogFields,
  type ConnectionContext,
  mcpRequestContext,
  type Transport,
} from "../mcp/workspace-server.js";
import type { PolicyWaitContext, PolicyWaitOutcome } from "../policy-enforcement.js";
import {
  DEVDESKTOP_WORKSPACE_APP_URI,
  LEGACY_WORKSPACE_APP_URI,
  OPENAI_WORKSPACE_APP_URI,
  WORKSPACE_APP_URI,
  isWorkspaceAppHashedUri,
  workspaceAppResourceKind,
} from "../workspace-app-resource.js";
import type { DatabaseHandle } from "../db/client.js";
import type { AgentPtyBindingStore } from "../agent-pty-bindings.js";
import type { MutationReceiptStore } from "../mutation-receipts.js";
import type { LiveWaiterRegistry } from "../acp-bridge.js";
import type { Request, Response } from "express";
import { readMcpToolSurface } from "../mcp/tool-names.js";
import { fingerprintToolCatalog, TOOL_CATALOG_ACK_METHOD } from "../mcp/tool-catalog-handshake.js";
import { parseNativeSurfaceCapability } from "../native-surface/types.js";
import { ReviewerContextStore } from "../mcp/context-authority.js";
import {
  extractTransportParticipantCredentials,
  hasTransportParticipantHeaders,
  verifyPersistedParticipantCredential,
} from "../participants/credential-authority.js";
import { rowToParticipantRecord } from "../participants/directory.js";
import { ParticipantError } from "../participants/types.js";

import type { McpHttpDeps } from "./request-context.js";

/** Authenticated session attachment and authorization continuity. Moved verbatim from mcp-http.ts. */
export function ptyReviewCredential(req: Request, deps: McpHttpDeps): {
  claims: WorkerTokenClaims;
  binding: NonNullable<ReturnType<AgentPtyBindingStore["getByProcessSession"]>>;
} | undefined {
  const token = req.header("x-kontrol-worker-token");
  if (!token || !deps.config.acpAgentSecret || !deps.agentPtyBindings) return undefined;
  try {
    const claims = verifyWorkerToken(token, deps.config.acpAgentSecret);
    const scope = claims.agentPtyReview;
    if (!scope || !Number.isSafeInteger(scope.processGeneration) || scope.processGeneration < 1) return undefined;
    const binding = deps.agentPtyBindings.getByProcessSession(scope.processSessionId);
    if (!binding || binding.id !== scope.bindingId || binding.processGeneration !== scope.processGeneration
      || !["attached", "detached"].includes(binding.status)
      || binding.workSessionId !== claims.workSessionId
      || binding.workspaceSessionId !== claims.workspaceSessionId
      || binding.runId !== claims.runId
      || binding.ownerPrincipalId !== `worker-work-session:${claims.workSessionId}`) return undefined;
    return { claims, binding };
  } catch {
    return undefined;
  }
}

export function presentsPtyReviewScope(token: string | undefined): boolean {
  if (!token) return false;
  try {
    const payload = token.split(".")[1];
    if (!payload) return false;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { agentPtyReview?: unknown; workerControl?: unknown };
    return claims.agentPtyReview !== undefined || claims.workerControl !== undefined;
  } catch {
    return false;
  }
}

const WORKER_CONTROL_TERMINAL_SESSION_STATUSES = new Set([
  "approved",
  "rejected",
  "cancelled",
  "failed",
  "failed_protocol",
]);

const WORKER_CONTROL_TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
]);

/** Compare verified worker-control claims against live work-session, lease,
 * and dispatch-attempt state so a cryptographically valid token from a
 * superseded or terminal attempt loses authority immediately. */
export function validateLiveWorkerControlClaims(
  verified: WorkerTokenClaims & { workerControl: NonNullable<WorkerTokenClaims["workerControl"]> },
  deps: Pick<McpHttpDeps, "workSessions" | "agentRegistry" | "agentPtyBindings">,
): boolean {
  const session = deps.workSessions?.get?.(verified.workSessionId);
  if (!session) return false;
  if (session.workspaceSessionId !== verified.workspaceSessionId) return false;
  if (WORKER_CONTROL_TERMINAL_SESSION_STATUSES.has(session.status)) return false;

  const lease = deps.workSessions?.getWorkspaceLeaseForSession?.(verified.workSessionId);
  if (!lease || lease.leaseNonce !== verified.workspaceLeaseNonce) return false;
  const leaseExpiresMs = Date.parse(lease.expiresAt);
  if (!Number.isFinite(leaseExpiresMs) || leaseExpiresMs <= Date.now()) return false;

  const scope = verified.workerControl;
  if (scope.kind === "pty") {
    const binding = scope.processSessionId
      ? deps.agentPtyBindings?.getByProcessSession?.(scope.processSessionId)
      : undefined;
    if (!binding || !["attached", "detached"].includes(binding.status)) return false;
    return binding.processGeneration === scope.processGeneration
      && binding.workSessionId === verified.workSessionId
      && binding.workspaceSessionId === verified.workspaceSessionId;
  }

  if (!scope.runId || !scope.attemptNumber || !scope.agentId) return false;
  const run = deps.agentRegistry?.getRun?.(scope.runId);
  if (!run || run.workSessionId !== verified.workSessionId) return false;
  if (WORKER_CONTROL_TERMINAL_RUN_STATUSES.has(run.status)) return false;
  if (run.attemptNumber !== scope.attemptNumber) return false;

  const latestAttempt = deps.agentRegistry?.getLatestDispatchAttemptForRun?.(scope.runId);
  if (!latestAttempt) return false;
  if (latestAttempt.attemptNumber !== scope.attemptNumber) return false;
  if (latestAttempt.agentId !== scope.agentId) return false;
  if (latestAttempt.status !== "accepted" && latestAttempt.status !== "dispatching") return false;

  if (scope.providerGeneration) {
    // Fail closed: if the token binds a providerGeneration, the authoritative
    // dispatch attempt MUST have a hash-verified execution identity proving
    // that exact providerGeneration. Missing/corrupt/unpinned = reject.
    const verifiedIdentity = verifyExecutionIdentity(latestAttempt);
    if (!verifiedIdentity.ok) return false;
    if (!verifiedIdentity.identity.providerGeneration || verifiedIdentity.identity.providerGeneration !== scope.providerGeneration) {
      return false;
    }
  }
  return true;
}

export type WorkerAuthenticationRejectionCode =
  | "worker_token_invalid"
  | "worker_token_expired"
  | "worker_attempt_superseded"
  | "worker_lease_lost"
  | "worker_scope_mismatch";

export type WorkerAuthenticationResult =
  | { kind: "absent" }
  | { kind: "authenticated"; claims: WorkerTokenClaims }
  | { kind: "rejected"; code: WorkerAuthenticationRejectionCode };

export interface WorkerMcpSessionBinding {
  workSessionId: string;
  workspaceSessionId?: string;
  runId?: string;
  attemptNumber?: number;
  agentId?: string;
  dispatchIdempotencyKey?: string;
  executionIdentitySha256?: string;
  workspaceLeaseNonce?: string;
}

export function buildWorkerMcpSessionBinding(claims: WorkerTokenClaims): WorkerMcpSessionBinding {
  const leaseNonce = (claims as WorkerTokenClaims & { workspaceLeaseNonce?: string }).workspaceLeaseNonce;
  return {
    workSessionId: claims.workSessionId,
    ...(claims.workspaceSessionId ? { workspaceSessionId: claims.workspaceSessionId } : {}),
    ...(claims.runId ? { runId: claims.runId } : {}),
    ...(typeof claims.attemptNumber === "number" ? { attemptNumber: claims.attemptNumber } : {}),
    ...(claims.agentId ? { agentId: claims.agentId } : {}),
    ...(claims.dispatchIdempotencyKey ? { dispatchIdempotencyKey: claims.dispatchIdempotencyKey } : {}),
    ...(claims.executionIdentitySha256 ? { executionIdentitySha256: claims.executionIdentitySha256 } : {}),
    ...(leaseNonce ? { workspaceLeaseNonce: leaseNonce } : {}),
  };
}

export function workerSessionBindingMatches(
  expected: WorkerMcpSessionBinding | undefined,
  actual: WorkerMcpSessionBinding | undefined,
): boolean {
  if (!expected || !actual) return false;
  return expected.workSessionId === actual.workSessionId
    && expected.workspaceSessionId === actual.workspaceSessionId
    && expected.runId === actual.runId
    && expected.attemptNumber === actual.attemptNumber
    && expected.agentId === actual.agentId
    && expected.dispatchIdempotencyKey === actual.dispatchIdempotencyKey
    && expected.executionIdentitySha256 === actual.executionIdentitySha256
    && expected.workspaceLeaseNonce === actual.workspaceLeaseNonce;
}

/** Central live validation for v2 attempt-bound general worker tokens.
 * Enforces non-terminal work session, current logical run, exact current
 * attemptNumber + agentId + dispatchIdempotencyKey, and exact verified
 * executionIdentitySha256 when carried by the token. Stale/superseded v2
 * tokens fail closed and cease to authenticate as a worker. */
export function classifyLiveWorkerAttemptClaims(
  claims: WorkerTokenClaims,
  deps: Pick<McpHttpDeps, "workSessions" | "agentRegistry">,
): { ok: true } | { ok: false; code: WorkerAuthenticationRejectionCode } {
  const isV2 = claims.tokenVersion === 2
    || (typeof claims.attemptNumber === "number" && typeof claims.agentId === "string");
  if (!isV2) return { ok: true };
  if (!claims.runId || !Number.isSafeInteger(claims.attemptNumber) || (claims.attemptNumber ?? 0) < 1 || !claims.agentId) {
    return { ok: false, code: "worker_token_invalid" };
  }
  const session = deps.workSessions?.get?.(claims.workSessionId);
  if (!session) return { ok: false, code: "worker_attempt_superseded" };
  if (claims.workspaceSessionId && session.workspaceSessionId !== claims.workspaceSessionId) {
    return { ok: false, code: "worker_scope_mismatch" };
  }
  if (WORKER_CONTROL_TERMINAL_SESSION_STATUSES.has(session.status)) {
    return { ok: false, code: "worker_attempt_superseded" };
  }

  if (claims.workspaceLeaseNonce) {
    const lease = deps.workSessions?.getWorkspaceLeaseForSession?.(claims.workSessionId);
    if (!lease || lease.leaseNonce !== claims.workspaceLeaseNonce) {
      return { ok: false, code: "worker_lease_lost" };
    }
    const leaseExpiresMs = Date.parse(lease.expiresAt);
    if (!Number.isFinite(leaseExpiresMs) || leaseExpiresMs <= Date.now()) {
      return { ok: false, code: "worker_lease_lost" };
    }
  }

  const run = deps.agentRegistry?.getRun?.(claims.runId);
  if (!run || run.workSessionId !== claims.workSessionId) {
    return { ok: false, code: "worker_scope_mismatch" };
  }
  if (WORKER_CONTROL_TERMINAL_RUN_STATUSES.has(run.status)) {
    return { ok: false, code: "worker_attempt_superseded" };
  }
  if (run.attemptNumber !== claims.attemptNumber) {
    return { ok: false, code: "worker_attempt_superseded" };
  }

  const latestAttempt = deps.agentRegistry?.getLatestDispatchAttemptForRun?.(claims.runId);
  if (!latestAttempt) return { ok: false, code: "worker_attempt_superseded" };
  if (latestAttempt.attemptNumber !== claims.attemptNumber) {
    return { ok: false, code: "worker_attempt_superseded" };
  }
  if (latestAttempt.agentId !== claims.agentId) {
    return { ok: false, code: "worker_scope_mismatch" };
  }
  if (latestAttempt.status !== "accepted" && latestAttempt.status !== "dispatching") {
    return { ok: false, code: "worker_attempt_superseded" };
  }
  if (claims.dispatchIdempotencyKey && latestAttempt.dispatchIdempotencyKey !== claims.dispatchIdempotencyKey) {
    return { ok: false, code: "worker_attempt_superseded" };
  }
  if (claims.executionIdentitySha256) {
    const verifiedIdentity = verifyExecutionIdentity(latestAttempt);
    if (!verifiedIdentity.ok || verifiedIdentity.identitySha256 !== claims.executionIdentitySha256) {
      return { ok: false, code: "worker_attempt_superseded" };
    }
  }
  return { ok: true };
}

export function validateLiveWorkerAttemptClaims(
  claims: WorkerTokenClaims,
  deps: Pick<McpHttpDeps, "workSessions" | "agentRegistry">,
): boolean {
  return classifyLiveWorkerAttemptClaims(claims, deps).ok;
}

/** A presented native-worker-control credential is valid only while its
 * signature, expiry and binding shape verify against the current secret. */
export function hasValidWorkerControlScope(token: string | undefined, secret: string | undefined): boolean {
  if (!token || !secret) return false;
  try {
    verifyWorkerControlClaims({ token, secret, now: Date.now() });
    return true;
  } catch {
    return false;
  }
}

export function authenticatedConnection(req: Request, deps: McpHttpDeps, requestId?: string): {
  context: ConnectionContext;
  workerClaims?: WorkerTokenClaims;
  workerAuth: WorkerAuthenticationResult;
} {
  const { config } = deps;
  const peer = req.peerPrincipal;
  const body = req.body as {
    params?: {
      clientInfo?: { name?: unknown };
      capabilities?: { extensions?: Record<string, unknown> };
      _meta?: Record<string, unknown>;
    };
    clientInfo?: { name?: unknown };
  } | undefined;
  const clientName = body?.params?.clientInfo?.name ?? body?.clientInfo?.name;
  const clientPlatformHint = typeof clientName === "string" ? clientName.slice(0, 200) : undefined;
  const metaCapabilities = body?.params?._meta?.["io.modelcontextprotocol/clientCapabilities"];
  const initCapabilities = body?.params?.capabilities;
  const mergedExtensions: Record<string, unknown> = {
    ...(initCapabilities && typeof initCapabilities === "object" && initCapabilities.extensions && typeof initCapabilities.extensions === "object"
      ? initCapabilities.extensions
      : {}),
    ...(metaCapabilities && typeof metaCapabilities === "object" && (metaCapabilities as { extensions?: unknown }).extensions && typeof (metaCapabilities as { extensions?: unknown }).extensions === "object"
      ? ((metaCapabilities as { extensions: Record<string, unknown> }).extensions)
      : {}),
  };
  const capabilities = Object.keys(mergedExtensions).length > 0
    ? { extensions: mergedExtensions }
    : (metaCapabilities && typeof metaCapabilities === "object"
        ? metaCapabilities as { extensions?: Record<string, unknown> }
        : initCapabilities && typeof initCapabilities === "object"
          ? initCapabilities as { extensions?: Record<string, unknown> }
          : undefined);
  const nativeSurfaceCapability = parseNativeSurfaceCapability(capabilities);
  if (peer) {
    return {
      context: {
        authenticatedRole: "peer",
        authSource: "peer_token",
        authenticatedPrincipalId: peer.principalId,
        listenerKind: "peer",
        peerCapabilities: peer.capabilities,
        peerGrantedRoots: peer.grantedRoots,
        conversationId: conversationId(req),
        clientPlatformHint,
        clientCapabilities: capabilities,
        ...(nativeSurfaceCapability ? { nativeSurfaceCapability } : {}),
      },
      workerAuth: { kind: "absent" },
    };
  }

  let workerClaims: WorkerTokenClaims | undefined;
  let workerAuth: WorkerAuthenticationResult = { kind: "absent" };
  const workerToken = req.header("x-kontrol-worker-token")?.trim();
  if (workerToken) {
    if (!config.acpAgentSecret) {
      workerAuth = { kind: "rejected", code: "worker_token_invalid" };
    } else {
      try {
        workerClaims = verifyWorkerToken(workerToken, config.acpAgentSecret);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logEvent(config.logging, "warn", "worker_token_rejected", {
          requestId,
          reason,
          ...requestLogFields(req, config),
        });
        workerAuth = {
          kind: "rejected",
          code: /expired/i.test(reason) ? "worker_token_expired" : "worker_token_invalid",
        };
      }
    }
  }
  const ptyCredential = ptyReviewCredential(req, deps);
  if (workerClaims?.agentPtyReview && !ptyCredential) {
    workerClaims = undefined;
    workerAuth = { kind: "rejected", code: "worker_scope_mismatch" };
  }
  if (ptyCredential) workerClaims = ptyCredential.claims;
  // Enforce live attempt-bound authority for v2 general worker tokens centrally
  // (excluding narrow workerControl/PTY credentials which have their own gates).
  if (workerClaims && !workerClaims.workerControl && !workerClaims.agentPtyReview) {
    const liveValidation = classifyLiveWorkerAttemptClaims(workerClaims, deps);
    if (!liveValidation.ok) {
      logEvent(config.logging, "warn", "worker_attempt_token_fenced", {
        requestId,
        workSessionId: workerClaims.workSessionId,
        runId: workerClaims.runId,
        attemptNumber: workerClaims.attemptNumber,
        agentId: workerClaims.agentId,
        rejectionCode: liveValidation.code,
        ...requestLogFields(req, config),
      });
      // K-150-008: the authoritative fence receipt is a durable event, not the
      // operator journal. The id is deterministic so a retried probe cannot
      // create a second, ambiguous authority record.
      const probeCorrelationId = req.header("x-kontrol-fence-probe") ?? requestId ?? randomUUID();
      const fenceEventId = `worker_fence_${createHash("sha256")
        .update(`${workerClaims.workSessionId}|${workerClaims.runId}|${workerClaims.attemptNumber}|${probeCorrelationId}`)
        .digest("hex").slice(0, 32)}`;
      const fencePayload = {
        event: "worker_attempt_token_fenced",
        workSessionId: workerClaims.workSessionId,
        runId: workerClaims.runId,
        attemptNumber: workerClaims.attemptNumber,
        agentId: workerClaims.agentId,
        principalId: workerClaims.agentId,
        operation: "worker_attempt_token_validation",
        rejectionCode: "worker_attempt_token_fenced",
        workerRejectionCode: liveValidation.code,
        probeCorrelationId,
        requestId,
        observedAt: new Date().toISOString(),
      };
      try {
        // K-151-009: use the canonical event store so durable sequencing,
        // subscriber notification and idempotent replay are preserved.
        deps.eventStore.appendEvent({
          id: fenceEventId,
          type: "worker.attempt_token_fenced",
          sessionId: workerClaims.workSessionId,
          payload: fencePayload,
        }, { publish: true });
      } catch (error) {
        logEvent(config.logging, "warn", "worker_fence_event_persistence_failed", {
          requestId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      workerClaims = undefined;
      workerAuth = { kind: "rejected", code: liveValidation.code };
    }
  }
  // Native-worker question channel: signed ACP/PTY binding, narrow tool set.
  const workerControlToken = workerToken;
  type VerifiedWorkerControlClaims = WorkerTokenClaims & { workerControl: NonNullable<WorkerTokenClaims["workerControl"]> };
  let workerControlClaims: VerifiedWorkerControlClaims | undefined;
  if (workerControlToken && config.acpAgentSecret) {
    try {
      const verified = verifyWorkerControlClaims({
        token: workerControlToken, secret: config.acpAgentSecret, now: Date.now(),
      });
      if (validateLiveWorkerControlClaims(verified, deps)) {
        workerControlClaims = verified;
        if (!ptyCredential) workerClaims = verified;
      } else {
        // Stale/superseded attempt token must never fall through as a generic worker.
        if (workerClaims?.workerControl) workerClaims = undefined;
        workerAuth = { kind: "rejected", code: "worker_attempt_superseded" };
      }
    } catch {
      // Non-worker-control tokens fail verification here; general worker auth above governs them.
    }
  }
  if (workerClaims) {
    workerAuth = { kind: "authenticated", claims: workerClaims };
  } else if (workerToken && workerAuth.kind === "absent") {
    workerAuth = { kind: "rejected", code: "worker_token_invalid" };
  }
  // K-WAKE-R2-005: Authenticate dedicated external reviewer bearer credential (`Bearer krv_...`)
  // BEFORE falling back to generic reviewer/OAuth paths. Works on hosts without custom headers
  // and ALWAYS locks the connection to `effectiveMcpProfile: "external_invocation_reviewer"`.
  const rawAuthBearer = req.header("authorization")?.trim() ?? "";
  const externalReviewerBearerToken = rawAuthBearer.startsWith(`Bearer ${EXTERNAL_REVIEWER_TOKEN_PREFIX}`)
    ? rawAuthBearer.slice(7).trim()
    : req.header("x-kontrol-external-reviewer-token")?.trim().startsWith(EXTERNAL_REVIEWER_TOKEN_PREFIX)
      ? req.header("x-kontrol-external-reviewer-token")!.trim()
      : undefined;
  const verifiedExternalEnrollment = externalReviewerBearerToken && deps.db
    ? new ExternalReviewerEnrollmentStore(deps.db).authenticateCredential(externalReviewerBearerToken)
    : undefined;

  // P0: Accept the narrow automated WebUI reviewer secret ONLY via its dedicated
  // header (never silently via the generic X-Kontrol-Reviewer-Token header).
  const verifiedWebUiReviewer = !verifiedExternalEnrollment
    && Boolean(config.webuiReviewerSecret)
    && constantTimeStringEqual(req.header("x-kontrol-webui-reviewer-token"), config.webuiReviewerSecret);
  const verifiedReviewer = !verifiedExternalEnrollment
    && !verifiedWebUiReviewer
    && !deps.publicListener?.()
    && constantTimeStringEqual(req.header("x-kontrol-reviewer-token"), config.acpReviewerSecret);
  const verifiedTunnelReviewer = !verifiedExternalEnrollment
    && !verifiedWebUiReviewer
    && !deps.publicListener?.()
    && config.authMode === "tunnel"
    && constantTimeStringEqual(req.header("x-kontrol-tunnel-reviewer"), config.tunnelReviewerSecret);
  const oauthScopes = Array.isArray(req.auth?.scopes) ? req.auth.scopes : [];
  // Only lock an OAuth session to the narrow 12-tool external_invocation_reviewer
  // catalog when the token carries `kontrol:external_reviewer` WITHOUT broad
  // `kontrol` operator scope. Standard MCP hosts (e.g. ChatGPT) request all
  // advertised `scopes_supported` ("kontrol kontrol:external_reviewer"); holding
  // full `kontrol` scope must keep the full workspace/operator tool surface.
  const isOAuthExternalReviewerScope = deps.oauthEnabled()
    && oauthScopes.includes("kontrol:external_reviewer")
    && !oauthScopes.includes("kontrol");
  const verifiedOAuthReviewer = !verifiedExternalEnrollment && !verifiedWebUiReviewer && deps.oauthEnabled() && oauthScopes.some((scope) =>
    scope === "kontrol" || scope === "kontrol:review" || scope === "kontrol:approve"
      || scope === "kontrol:mission" || scope === "kontrol:dispatch" || scope === "kontrol:external_reviewer",
  );
  // Tunnel-service-agnostic authenticated client connector (Tailscale, Ocliv,
  // Cloudflare Tunnel, Caddy, AgentGateway, etc.). Strictly role="client",
  // never promoted to reviewer. Accepts X-Kontrol-Connector-Token or
  // Authorization: Bearer <connectorSecret> when OAuth is not active.
  const matchedClientConnector = (() => {
    if (workerClaims || verifiedWebUiReviewer || verifiedReviewer || verifiedTunnelReviewer || verifiedOAuthReviewer || req.auth?.clientId) {
      return undefined;
    }
    const connectors = config.clientConnectors;
    if (!connectors || connectors.length === 0) return undefined;
    const explicitHeader = req.header("x-kontrol-connector-token")?.trim();
    const authHeader = !deps.oauthEnabled() ? req.header("authorization")?.trim() : undefined;
    const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
    const candidate = explicitHeader || bearerToken;
    if (!candidate) return undefined;
    for (const connector of connectors) {
      if (constantTimeStringEqual(candidate, connector.secret)) {
        return connector;
      }
    }
    return undefined;
  })();
  // Server-resolved federated participant authentication at transport ingress (F-005, F-020).
  // Credentials live in transport headers (X-Kontrol-Participant-Id +
  // X-Kontrol-Participant-Token or Authorization: Participant <id>:<token>),
  // never in ordinary model-visible tool arguments.
  //
  // F-020: Presenting participant transport headers TOGETHER with another explicit
  // auth identity (reviewer/webui/tunnel/worker/connector/OAuth) MUST FAIL CLOSED
  // rather than silently switching identity!
  let authenticatedParticipant: ConnectionContext["authenticatedParticipant"];
  let participantAuthError: string | undefined;
  const participantHeaderBag = {
    participantId: req.header("x-kontrol-participant-id"),
    participantToken: req.header("x-kontrol-participant-token"),
    authorization: req.header("authorization"),
  };
  const presentsParticipantHeaders = hasTransportParticipantHeaders(participantHeaderBag);
  const transportParticipantCreds = extractTransportParticipantCredentials(participantHeaderBag);
  const presentsOtherExplicitAuth = Boolean(
    workerToken
    || req.header("x-kontrol-reviewer-token")?.trim()
    || req.header("x-kontrol-webui-reviewer-token")?.trim()
    || req.header("x-kontrol-tunnel-reviewer")?.trim()
    || req.header("x-kontrol-connector-token")?.trim()
    || /^Bearer\s+/i.test(req.header("authorization")?.trim() ?? "")
    || verifiedOAuthReviewer
    || req.auth?.clientId
    || matchedClientConnector,
  );
  if (presentsParticipantHeaders && presentsOtherExplicitAuth) {
    participantAuthError = "conflicting_auth_headers";
  } else if (presentsParticipantHeaders && !transportParticipantCreds) {
    participantAuthError = "invalid_credential";
  } else if (transportParticipantCreds) {
    if (!deps.db) {
      participantAuthError = "invalid_credential";
    } else {
      try {
        const row = verifyPersistedParticipantCredential(deps.db, {
          participantId: transportParticipantCreds.participantId,
          rawToken: transportParticipantCreds.token,
        });
        const record = rowToParticipantRecord(row);
        if (record.enrollmentStatus === "approved" || record.enrollmentStatus === "draining") {
          authenticatedParticipant = {
            participantId: record.participantId,
            principalId: record.principalId,
            transportType: record.transportType,
            credentialGeneration: record.credentialGeneration,
            ...(record.acpAgentId ? { acpAgentId: record.acpAgentId } : {}),
            ...(record.peerId ? { peerId: record.peerId } : {}),
            effectiveCapabilities: record.effectiveCapabilities,
            workspaceScope: record.workspaceScope,
          };
        } else {
          participantAuthError = record.enrollmentStatus;
        }
      } catch (error) {
        participantAuthError = error instanceof ParticipantError ? error.code : "invalid_credential";
      }
    }
  }

  const authenticatedPrincipalId = workerClaims
    ? `worker-work-session:${workerClaims.workSessionId}`
    : authenticatedParticipant
      ? `participant:${authenticatedParticipant.participantId}`
      : verifiedWebUiReviewer
        ? "webui-reviewer"
        : req.auth?.clientId
          ? `oauth-client:${req.auth.clientId}`
          : matchedClientConnector
            ? matchedClientConnector.principalId
            : verifiedReviewer
              ? "reviewer-token"
              : verifiedTunnelReviewer
                ? "tunnel-reviewer"
                : undefined;
  const presentedReviewerContext = req.header("x-kontrol-reviewer-context")?.trim();
  let trustedOwnerContextId: string | undefined;
  let reviewerContextId: string | undefined;
  let reviewerContextScope: ConnectionContext["reviewerContextScope"];
  let reviewerContextGeneration: number | undefined;
  let reviewerContextDenialReason: ConnectionContext["reviewerContextDenialReason"];
  // Automated WebUI reviewer NEVER receives globalRecoveryCapability.
  let globalRecoveryCapability = !verifiedWebUiReviewer && Boolean(verifiedReviewer || verifiedTunnelReviewer);

  if (presentedReviewerContext) {
    // A presented capability token overrides implicit token-level global recovery;
    // if it is invalid/expired/revoked, fail closed instead of falling back.
    globalRecoveryCapability = false;
    if (!deps.db) {
      reviewerContextDenialReason = "review_context_invalid";
    } else {
      const store = new ReviewerContextStore(deps.db);
      const verification = store.verifyToken(presentedReviewerContext, {
        principalId: authenticatedPrincipalId,
      });
      if (verification.ok) {
        trustedOwnerContextId = verification.record.ownerContextId;
        reviewerContextId = verification.record.id;
        reviewerContextScope = verification.record.scopeKind;
        reviewerContextGeneration = verification.record.generation;
        globalRecoveryCapability = verification.record.scopeKind === "global_recovery";
      } else if (
        verification.reason === "review_context_invalid"
        || verification.reason === "review_context_expired"
        || verification.reason === "review_context_revoked"
        || verification.reason === "review_scope_forbidden"
      ) {
        reviewerContextDenialReason = verification.reason;
      } else {
        reviewerContextDenialReason = "review_context_invalid";
      }
    }
  } else if (
    verifiedOAuthReviewer
    && oauthScopes.includes("kontrol")
    && !verifiedExternalEnrollment
    && !verifiedWebUiReviewer
    && authenticatedPrincipalId
  ) {
    // Broad-scope OAuth owner hosts (e.g. ChatGPT over public OAuth) operate
    // statelessly and cannot inject custom x-kontrol-reviewer-context headers.
    // Bind a strictly principal-scoped server-issued context so this OAuth
    // principal can open and settle ITS OWN approvals without granting
    // cross-principal global recovery or weakening narrow reviewer boundaries.
    trustedOwnerContextId = `v2:principal:${authenticatedPrincipalId}`;
    reviewerContextId = `oauth-owner:${authenticatedPrincipalId}`;
    reviewerContextScope = "scoped";
  }

  const label = conversationId(req);
  const explicitWebUiProvider = (() => {
    const explicit = req.header("x-kontrol-webui-provider")?.trim().toLowerCase();
    if (explicit && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(explicit)) return explicit;
    if (clientPlatformHint) {
      if (/\bgemini\b|google[-_ ]?gemini/i.test(clientPlatformHint)) return "gemini";
      if (/\bchatgpt\b|\bopenai\b/i.test(clientPlatformHint)) return "chatgpt";
      if (/\bclaude\b|\banthropic\b/i.test(clientPlatformHint)) return "claude";
    }
    return undefined;
  })();
  // Dedicated `webui_reviewer_token` connections default to ChatGPT when no
  // explicit provider header/hint is present; generic authenticated `client`
  // connections (OAuth or connector_token) NEVER default to a provider without
  // explicit connector affinity or positive attribution, allowing provider-neutral
  // gateways (AgentGateway, Tailscale, Ocliv, Cloudflare, Caddy) to stay neutral.
  const webuiProvider = verifiedWebUiReviewer
    ? (explicitWebUiProvider ?? "chatgpt")
    : (!workerClaims && !verifiedReviewer && !verifiedTunnelReviewer && !verifiedOAuthReviewer && authenticatedPrincipalId)
      ? (matchedClientConnector?.provider ?? explicitWebUiProvider)
      : undefined;
  // Server-derived connector identity:
  // - Dedicated `webui_reviewer_token` connections are ALWAYS bound to
  //   `webui-reviewer:<provider>`.
  // - Verified `connector_token` connections are ALWAYS bound to their
  //   server-configured `connectorIdentity` (never unsigned request headers).
  // - Trusted reviewer/tunnel boundaries may pass an explicit connector ID.
  // - Generic OAuth/authenticated `client` connections ALWAYS derive their
  //   connectorIdentity from their server-authenticated principal (e.g.
  //   `oauth-client:<clientId>`), NEVER from an unsigned request header, so
  //   client A cannot spoof client B's connector identity.
  const trustedBoundary = verifiedWebUiReviewer || verifiedTunnelReviewer || verifiedReviewer;
  const connectorHeader = trustedBoundary ? req.header("x-kontrol-connector-id")?.trim() : undefined;
  const connectorIdentity = verifiedWebUiReviewer
    ? `webui-reviewer:${webuiProvider ?? "chatgpt"}`
    : matchedClientConnector
      ? matchedClientConnector.connectorIdentity
      : (connectorHeader && /^[A-Za-z0-9._:@/-]{1,128}$/.test(connectorHeader))
        ? connectorHeader
        : authenticatedPrincipalId
          ? authenticatedPrincipalId
          : undefined;
  const effectivePrincipalId = verifiedExternalEnrollment
    ? verifiedExternalEnrollment.reviewerPrincipalId
    : authenticatedPrincipalId;
  const effectiveConnectorIdentity = verifiedExternalEnrollment
    ? verifiedExternalEnrollment.connectorIdentity
    : connectorIdentity;
  const externalEnrollmentFields = (() => {
    if (verifiedExternalEnrollment) {
      const requestedEnrollmentId = req.header("x-kontrol-external-enrollment-id")?.trim();
      const requestedEnrollmentMismatch = Boolean(
        requestedEnrollmentId && requestedEnrollmentId !== verifiedExternalEnrollment.id,
      );
      // K-WAKE-R3-002: A restricted external reviewer credential MUST NEVER lose
      // its narrow catalog/profile restriction even when a request presents a
      // mismatched enrollment header.
      return {
        externalEnrollmentId: verifiedExternalEnrollment.id,
        externalEnrollmentGeneration: verifiedExternalEnrollment.generation,
        externalCredentialGeneration: verifiedExternalEnrollment.credentialGeneration,
        invocationReviewerCatalog: true,
        effectiveMcpProfile: "external_invocation_reviewer" as const,
        ...(requestedEnrollmentMismatch ? { reviewerContextDenialReason: "review_scope_forbidden" as const } : {}),
      };
    }
    const requestedEnrollmentId = req.header("x-kontrol-external-enrollment-id")?.trim();
    if (isOAuthExternalReviewerScope) {
      if (!effectivePrincipalId || !deps.db) {
        return { invocationReviewerCatalog: true, effectiveMcpProfile: "external_invocation_reviewer" as const };
      }
      if (requestedEnrollmentId) {
        const authz = new ExternalReviewerEnrollmentStore(deps.db).authorize({
          enrollmentId: requestedEnrollmentId,
          authenticatedPrincipalId: effectivePrincipalId,
          connectorIdentity: effectiveConnectorIdentity,
        });
        if (!authz.ok) {
          return {
            invocationReviewerCatalog: true,
            effectiveMcpProfile: "external_invocation_reviewer" as const,
            reviewerContextDenialReason: "review_scope_forbidden" as const,
          };
        }
        return {
          externalEnrollmentId: authz.enrollment.id,
          invocationReviewerCatalog: true,
          effectiveMcpProfile: "external_invocation_reviewer" as const,
        };
      }
      const active = new ExternalReviewerEnrollmentStore(deps.db).listActiveForReviewer(
        effectivePrincipalId,
        effectiveConnectorIdentity,
      );
      return {
        ...(active.length === 1 ? { externalEnrollmentId: active[0]!.id } : {}),
        invocationReviewerCatalog: true,
        effectiveMcpProfile: "external_invocation_reviewer" as const,
      };
    }
    if (!requestedEnrollmentId) {
      // K-WAKE-MULTI-INGRESS / K-WAKE-MI-006: For an authenticated trusted
      // operator connector (tunnel, local reviewer token, or broad-scope OAuth)
      // that cannot dynamically inject x-kontrol-external-enrollment-id, bind an
      // owner-authorized active unexpired enrollment matching
      // (effectivePrincipalId, effectiveConnectorIdentity) when unambiguous
      // (exactly 1 active unexpired enrollment). Preserves the operator's
      // existing profile while enforcing full server-side enrollment
      // authorization on every invocation operation.
      const isBroadOAuthOperator = verifiedOAuthReviewer && !isOAuthExternalReviewerScope;
      const isTrustedOperatorIngress = (verifiedTunnelReviewer || verifiedReviewer || isBroadOAuthOperator)
        && !verifiedWebUiReviewer
        && !workerClaims
        && !authenticatedParticipant
        && participantAuthError !== "conflicting_auth_headers";
      if (isTrustedOperatorIngress && effectivePrincipalId && deps.db) {
        const active = new ExternalReviewerEnrollmentStore(deps.db).listActiveForReviewer(
          effectivePrincipalId,
          effectiveConnectorIdentity,
        );
        if (active.length === 1) {
          return { externalEnrollmentId: active[0]!.id };
        }
      }
      return {};
    }
    if (!effectivePrincipalId || !deps.db || workerClaims || participantAuthError === "conflicting_auth_headers") {
      return {};
    }
    const authz = new ExternalReviewerEnrollmentStore(deps.db).authorize({
      enrollmentId: requestedEnrollmentId,
      authenticatedPrincipalId: effectivePrincipalId,
      connectorIdentity: effectiveConnectorIdentity,
    });
    if (!authz.ok) {
      return { reviewerContextDenialReason: "review_scope_forbidden" as const };
    }
    return {
      externalEnrollmentId: authz.enrollment.id,
      invocationReviewerCatalog: true,
      effectiveMcpProfile: "external_invocation_reviewer" as const,
    };
  })();

  const context: ConnectionContext = {
    authenticatedRole: participantAuthError === "conflicting_auth_headers"
      ? "client"
      : workerClaims
        ? "worker"
        : verifiedExternalEnrollment || verifiedWebUiReviewer || verifiedReviewer || verifiedTunnelReviewer || verifiedOAuthReviewer
          ? "reviewer"
          : "client",
    listenerKind: deps.publicListener?.() ? "owner_public" : "owner",
    authSource: participantAuthError === "conflicting_auth_headers"
      ? "anonymous"
      : workerClaims
        ? "worker_token"
        : verifiedExternalEnrollment
          ? "external_reviewer_token"
          : verifiedWebUiReviewer
            ? "webui_reviewer_token"
            : matchedClientConnector
              ? "connector_token"
              : verifiedReviewer
                ? "reviewer_token"
                : verifiedTunnelReviewer
                  ? "tunnel_reviewer"
                  : deps.oauthEnabled()
                    ? "oauth"
                    : "anonymous",
    ...(deps.oauthEnabled() && oauthScopes.length > 0 ? { oauthScopes } : {}),
    authenticatedPrincipalId: participantAuthError === "conflicting_auth_headers" ? undefined : effectivePrincipalId,
    ...(workerClaims && participantAuthError !== "conflicting_auth_headers" ? { effectiveMcpProfile: "worker" as const } : {}),
    ...(verifiedWebUiReviewer ? { webuiAutomation: true, webuiProvider, effectiveMcpProfile: "browser_reviewer" as const } : webuiProvider ? { webuiProvider } : {}),
    ...(!workerClaims && !verifiedWebUiReviewer && !verifiedExternalEnrollment && !authenticatedParticipant
      && req.header("x-kontrol-mcp-profile")?.trim() === "origin_recovery"
      && Boolean(effectivePrincipalId)
      ? { effectiveMcpProfile: "origin_recovery" as const }
      : {}),
    ...externalEnrollmentFields,
    ...(effectiveConnectorIdentity ? { connectorIdentity: effectiveConnectorIdentity } : {}),
    ...(req.header("x-kontrol-origin-id")?.trim() ? { presentedOriginId: req.header("x-kontrol-origin-id")!.trim() } : {}),
    ...(req.header("x-kontrol-origin-resume-token")?.trim() ? { presentedOriginResumeToken: req.header("x-kontrol-origin-resume-token")!.trim() } : {}),
    ...(trustedOwnerContextId ? { trustedOwnerContextId } : {}),
    ...(reviewerContextId ? { reviewerContextId } : {}),
    ...(reviewerContextScope ? { reviewerContextScope } : {}),
    ...(reviewerContextGeneration !== undefined ? { reviewerContextGeneration } : {}),
    ...(globalRecoveryCapability ? { globalRecoveryCapability: true } : {}),
    ...(reviewerContextDenialReason ? { reviewerContextDenialReason } : {}),
    // K-REV-028A: server-verified rotation fence for approval continuity.
    // Peer grant revision, external-enrollment credential generation, and
    // reviewer-context generation all fence recovery of prior approvals.
    ...((() => {
      const candidates = [
        authenticatedParticipant?.credentialGeneration,
        verifiedExternalEnrollment?.credentialGeneration,
        reviewerContextGeneration,
      ].filter((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
      return candidates.length > 0
        ? { continuityCredentialGeneration: Math.max(...candidates) }
        : {};
    })()),
    workspaceSessionId: workerClaims?.workspaceSessionId || req.header("x-kontrol-workspace-session") || undefined,
    workSessionId: workerClaims?.workSessionId,
    runId: workerClaims?.runId || req.header("x-kontrol-run") || undefined,
    continuationId: workerClaims?.continuationId || req.header("x-kontrol-continuation") || undefined,
    ...(ptyCredential ? { agentPtyReviewBinding: {
      bindingId: ptyCredential.binding.id,
      processSessionId: ptyCredential.binding.processSessionId,
      processGeneration: ptyCredential.binding.processGeneration,
    } } : {}),
    ...(workerControlClaims ? { workerControlBinding: {
      kind: workerControlClaims.workerControl.kind,
      bindingId: workerControlClaims.workerControl.bindingId,
      ...(workerControlClaims.workerControl.runId ? { runId: workerControlClaims.workerControl.runId } : {}),
      ...(workerControlClaims.workerControl.attemptNumber !== undefined ? { attemptNumber: workerControlClaims.workerControl.attemptNumber } : {}),
      ...(workerControlClaims.workerControl.agentId ? { agentId: workerControlClaims.workerControl.agentId } : {}),
      ...(workerControlClaims.workerControl.providerGeneration ? { providerGeneration: workerControlClaims.workerControl.providerGeneration } : {}),
    } } : {}),
    ...(workerClaims && typeof workerClaims.attemptNumber === "number" && Number.isSafeInteger(workerClaims.attemptNumber) && workerClaims.attemptNumber >= 1 && typeof workerClaims.agentId === "string" && workerClaims.agentId.trim().length > 0 ? {
      workerAttemptBinding: {
        ...(workerClaims.runId ? { runId: workerClaims.runId } : {}),
        attemptNumber: workerClaims.attemptNumber,
        agentId: workerClaims.agentId.trim(),
        ...(workerClaims.dispatchIdempotencyKey ? { dispatchIdempotencyKey: workerClaims.dispatchIdempotencyKey } : {}),
        ...(workerClaims.executionIdentitySha256 ? { executionIdentitySha256: workerClaims.executionIdentitySha256 } : {}),
      },
    } : {}),
    workspaceLeaseNonce:
      (workerClaims as (WorkerTokenClaims & { workspaceLeaseNonce?: string }) | undefined)?.workspaceLeaseNonce
      || (workerClaims ? req.header("x-kontrol-workspace-lease-nonce") ?? undefined : undefined),
    conversationId: label,
    ...(label ? { conversationLabel: label } : {}),
    clientPlatformHint,
    clientCapabilities: capabilities,
    ...(nativeSurfaceCapability ? { nativeSurfaceCapability } : {}),
    ...(authenticatedParticipant ? { authenticatedParticipant } : {}),
    ...(participantAuthError ? { participantAuthError } : {}),
  };
  return { context, workerClaims, workerAuth };
}

export function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}
