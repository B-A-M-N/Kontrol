import { execSync } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { Socket } from "node:net";
import os from "node:os";
import { join, dirname, relative, resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ListToolsRequestSchema } from "@modelcontextprotocol/core";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { requireBearerAuth } from "@modelcontextprotocol/server-legacy/auth";
import { hostHeaderValidation, localhostHostValidation } from "@modelcontextprotocol/express";
import { McpServer, isInitializeRequest, checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import express from "express";
import type { Express, NextFunction, Request, Response } from "express";
import * as z from "zod/v4";
import { applyPatch, parsePatch } from "./apply-patch.js";
import { loadConfig, resolveConfiguredWebUiReturnPath, type ServerConfig, type WidgetMode } from "./config.js";
import { createGoalStore } from "./goal-store.js";
import {
  logEvent,
  requestIp,
  requestPath,
  commandPreview,
  sessionIdPrefix,
} from "./logger.js";
import {
  editFileTool,
  findFilesTool,
  grepFilesTool,
  listDirectoryTool,
  readFileTool,
  runShellTool,
  writeFileTool,
} from "./pi-tools.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import { ProcessSessionManager, type ProcessSnapshot } from "./process-sessions.js";
import { createAgentPtyBindingStore } from "./agent-pty-bindings.js";
import { removeStaleAgentPtyReviewCredentials } from "./agent-pty-review-credential.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { FilesystemSnapshotStore } from "./filesystem-snapshot-store.js";
import { createMaintenanceCoordinator } from "./runtime/maintenance.js";
import { createDatabaseIntegrityMonitor } from "./runtime/database-integrity.js";
import { createStartupReconciliation, inspectWorkflowLifecycleRecovery } from "./server/startup-recovery.js";
import { inspectServerProviderConfigReadiness } from "./deployment/qualification-window.js";
import { createShutdownController, McpDrainIncompleteError } from "./server/shutdown.js";
import { createAcpRuntime } from "./server/acp-runtime.js";
import { evaluateAdmissionExecutionEligibility, getAdmissionRecoveryHealth, recoverAbandonedAdmissionReservations } from "./mcp-origin/admission-reservations.js";
import {
  RuntimeQualificationReceiptStore,
  resolveRuntimeQualificationAuthority,
} from "./qualification/runtime-receipts.js";
import {
  deriveApprovalSubjectFingerprint,
  deriveWebUiSubjectFingerprint,
  readCurrentWebUiSubjectMaterial,
} from "./qualification/runtime-qualification.js";
import {
  createWebUiToolSurfaceAuthority,
  type WebUiModernCatalogEvent,
} from "./webui/tool-surface-authority.js";
import { classifyRouteReturnPathState, resolveReviewReturnPathIdentity } from "./webui/return-path-identity.js";
import { createWebUiReadinessHandler } from "./server/webui-readiness-controller.js";
import { readMcpToolSurface } from "./mcp/tool-names.js";
import {
  constantTimeStringEqual,
  createMcpServer,
  ConnectionContext,
  degradedAuditSnapshot,
  mcpRequestContext,
  requestLogFields,
  Transport,
  type McpRequestContext,
} from "./mcp/workspace-server.js";

export { constantTimeStringEqual } from "./mcp/workspace-server.js";
import { getGitEligibility } from "./git.js";
import { formatPathForPrompt } from "./skills.js";
import { createWorkspaceStore } from "./workspace-store.js";
import { formatAgentsPath, WorkspaceRegistry } from "./workspaces.js";
import { createWorkSessionManager, type WorkSessionManager } from "./work-sessions.js";
import { createAgentRegistryManager } from "./acp-registry.js";
import type { PersistentAcpRun } from "./acp/registry/types.js";
import { createAcpServer } from "./acp-server.js";
import { type ContinuationDispatcher, type LiveWaiterRegistry } from "./acp-bridge.js";
import { createEventStore } from "./event-log.js";
import { createContinuationManager } from "./continuation.js";
import { createDispatchOutbox } from "./dispatch-outbox.js";
import { createScheduledJobStore } from "./scheduling/scheduled-job-store.js";
import { createReviewRouteStore } from "./review-handoff/route-store.js";
import { createReviewThreadStore } from "./review-thread/thread-store.js";
import { createReviewerJobStore } from "./review-thread/reviewer-job-store.js";
import { mountReviewerAdminRoutes, mountProviderInstallationAdminRoutes, reconcileOwnerDecisionReceipts } from "./server/reviewer-admin-routes.js";
import { providePolicyApprovalAuthority } from "./policy/approval-authority.js";
import type { PolicyToolConfig } from "./policy/types.js";
import { createReviewerInvocationDispatcher } from "./reviewer-invocation/dispatcher.js";
import { drainReplacementObligations } from "./reviewer-invocation/replacement-materialization.js";
import { createReviewerInvocationBroker } from "./reviewer-invocation/broker.js";
import { ReviewerInvocationStore } from "./reviewer-invocation/invocation-store.js";
import { createInvocationProtocolPacketReader } from "./reviewer-invocation/protocol-packet-reader.js";
import { deriveContextPolicyFromRouteMode, deriveInvocationMode } from "./reviewer-invocation/types.js";
import { createReviewerBrowserController, createWebUiProjectBrowserAdapter } from "./review-browser/browser-controller.js";
import { createDefaultWebUiProviderRegistry } from "./review-browser/provider-registry.js";
import { createWebUiProjectBindingStore } from "./webui-projects/store.js";
import { createWebUiProjectService } from "./webui-projects/service.js";
import { createWebUiReviewBootstrap } from "./webui-projects/bootstrap.js";
import { createReviewerTurnDispatcher } from "./review-browser/turn-dispatcher.js";
import { probeAgent, setDefaultAcpTimeout } from "./acp-gateway.js";
import { createSupervisorRuns } from "./supervisor-runs.js";
import { createSupervisorModelDecisionStore } from "./supervisor-model/decision-store.js";
import { readMcpServerVersion } from "./mcp/tool-logging.js";
import { shutdownMissionVerifiers } from "./mission-verifier.js";
import { createReviewWorkflowService, type ReviewWorkflowService } from "./review-workflow.js";
import { databasePath, openDatabase, type DatabaseHandle } from "./db/client.js";
import { claimStateDirectory } from "./state-directory.js";
import { pruneUnreferencedMigrationBackups } from "./db/deployment-backup.js";
import { inspectDatabaseSchemaContract, LATEST_SCHEMA_VERSION } from "./db/migrations.js";
import { createPolicyEngine, policyCanAsk, type PolicyConfig, type PolicyEngine, type ApprovalScope } from "./policy.js";
import { createSqliteGrantStore } from "./policy-grants.js";
import { registerPolicyTools } from "./policy-tools.js";
import { createPolicyEnforcer, type PolicyInvocation, type PolicyEnforcer, type PolicyWaitContext, type PolicyWaitOutcome, ACP_TOOL_POLICY_NAMES, type PrincipalRole } from "./policy-enforcement.js";
import { authorizeWorkSessionAction } from "./work-session-action-guard.js";
import { verifyWorkerToken, type WorkerTokenClaims } from "./acp-worker-token.mjs";
import { createApprovalRequestManager } from "./approval-requests.js";
import { createApprovalAttentionDispatcher } from "./approval-attention/dispatcher.js";
import { createApprovalSurfaceEventStore, APPROVAL_SURFACE_RECENCY_MS } from "./approval-surface.js";
import { createMissionLedger } from "./mission-ledger.js";
import { createAgentMessageManager } from "./agent-messages.js";
import {
  createMutationReceiptStore,
  createRuntimeLockGenerationLiveness,
  type MutationReceiptStore,
} from "./mutation-receipts.js";
import { DEVDESKTOP_WORKSPACE_APP_URI, LEGACY_WORKSPACE_APP_URI, OPENAI_WORKSPACE_APP_URI, WORKSPACE_APP_BUILD_ID, WORKSPACE_APP_HTML, WORKSPACE_APP_URI, workspaceAppResourceKind, workspaceAppResourceMeta, workspaceAppToolMeta } from "./workspace-app-resource.js";
import { createRuntimeIdentityRecord, readBuildIdentity, readRuntimeIdentity, removeRuntimeIdentity, writeRuntimeIdentity } from "./runtime-identity.js";
import { acquireRuntimeLock, assertRuntimeLock, releaseRuntimeLock, runtimeLockPath, type RuntimeLockHandle } from "./runtime-lock.js";
import { resolveDeploymentContext, type DeploymentContext } from "./runtime-context.js";
import { mcpSessionIdleReason, mcpSessionIdleTtl } from "./mcp-session-policy.js";
import { LogicalContinuityIndex } from "./mcp-logical-continuity.js";
import { installCachedToolList, toolListCacheDiagnostics } from "./mcp-tool-list-cache.js";
import { isPathInsideRoot } from "./roots.js";
import { brandBuildId } from "./branded.js";


/**
 * P1 #24: MCP memory budget for adaptive session caps. Resolution order:
 * 1. KONTROL_MCP_MEMORY_BUDGET_BYTES (explicit deployment budget)
 * 2. cgroup memory limit (container ceiling), when readable
 * 3. total system memory
 */
import { createPolicyWaiterRegistry } from "./server/policy-waiters.js";
import { createMcpSessionLifecycle } from "./server/mcp-session-lifecycle.js";
import { createCachedAgentDispatchabilityProbe, healthz, readinessChecks, sendReadiness } from "./server/readiness.js";
import { handleDiagnostics } from "./server/diagnostics.js";
import { handleActivityData, handleActivityPage } from "./server/activity.js";
import { handleAgentPtyCredentialRenewal, handleMcpHttpRequest } from "./server/mcp-http.js";
import type { McpHttpDeps } from "./server/request-context.js";
import { ExpiredMcpOperationTracker } from "./server/mcp-expired-operations.js";
import { McpOperationDiagnostics } from "./server/mcp-operation-diagnostics.js";
import { McpQualificationEvidenceJournal } from "./server/mcp-qualification-evidence.js";
import {
  handleMcpRequestWithDeadline,
  McpAdmission,
  McpAdmissionUnavailableError,
  mcpAdmissionWeight,
  McpExecutionTimeoutError,
  mcpRequestHasExecutionDeadline,
} from "./server/mcp-admission.js";
import {
  ACP_HTTP_BODY_LIMIT_BYTES,
  MCP_HTTP_BODY_LIMIT_BYTES,
} from "./server/mcp-session-state.js";
import {
  authenticatedAcpBodyGate,
  conversationId,
  logicalClientId,
  logicalClientIdentity,
  mcpSessionLabel,
  rejectOversizedBody,
  resolveMcpMemoryBudget,
  sendJsonRpcError,
  setAssetHeaders,
  type McpPolicyWaiter,
  type McpSessionClientMetrics,
  type McpSessionMetrics,
  type McpSessionState,
  type McpSessionWindowKind,
  type McpTimingSample,
  type PhaseTimingSample,
  type RunningServer,
  uiBuildDirectory,
  type WorkspaceAppResourceMetrics,
} from "./server/mcp-session-state.js";
import { deriveAuth } from "./server/auth.js";
import { createOAuthAuthorityBus } from "./server/oauth-revocation-bus.js";
import { forceTerminateSessionResponses, forceDestroySessionSockets } from "./server/delivery-fencing.js";
import { createHttpApp, mountWorkspaceAppAssets } from "./server/app.js";
import { createPeerHttpApp } from "./server/peer-app.js";
import { createPublicMcpApp } from "./server/public-mcp-app.js";
import { trustedProxyPolicyForIngressProfiles } from "./ingress/proxy-context.js";
import { PeerCredentialRegistry } from "./peer/auth.js";
import { restorePeerWorktreeOwners } from "./peer/workspace-guard.js";
import { createWorkspaceAppResourceServer } from "./server/workspace-resource-route.js";
import { handleParticipantCredentialExchange } from "./participants/http-exchange-route.js";
// P1.2 decomposition: admission classes/weights/queue live in
// src/server/mcp-admission.ts; session-state types, identity derivation, and
// body gates live in src/server/mcp-session-state.ts. Re-export the public
// names so existing importers of ./server.js keep working unchanged.
export {
  ACP_HTTP_BODY_LIMIT_BYTES,
  authenticatedAcpBodyGate,
  MCP_HTTP_BODY_LIMIT_BYTES,
  rejectOversizedBody,
  sendJsonRpcError,
} from "./server/mcp-session-state.js";
export {
  McpAdmission,
  McpAdmissionUnavailableError,
  McpExecutionTimeoutError,
} from "./server/mcp-admission.js";
export { type RunningServer } from "./server/mcp-session-state.js";


export function createServer(config = loadConfig(), deploymentContext: DeploymentContext = resolveDeploymentContext()): RunningServer {
  // State-directory ownership fence first: verify-or-establish
  // state-owner.json before any component (OAuth store, managers) opens
  // the database, so mixed profiles can never share a state dir.
  const installationId = config.stateAccess
    ? claimStateDirectory(config.stateDir, config.stateAccess).stateId
    : undefined;
  // P0.3: module-level defaults are injected from parsed config, never read
  // from process.env at import time.
  setDefaultAcpTimeout(config.acpDispatchTimeoutMs);
  // P0 #9: the ACP surface requires at least one role credential. The legacy
  // shared secret is compatibility-only: when it is the sole credential (or
  // when it doubles as the operator ingress), warn — it carries broad
  // operator authority and should be split into agent/reviewer/adapter roles.
  if (config.acpEnabled && !config.acpSharedSecret && !config.acpAgentSecret && !config.acpReviewerSecret) {
    throw new Error(
      "ACP is enabled but no credentials are configured. Set KONTROL_ACP_AGENT_SECRET, " +
        "KONTROL_ACP_REVIEWER_SECRET, and KONTROL_ACP_ADAPTER_SECRET to long random values " +
        "(e.g. `openssl rand -hex 32`). KONTROL_ACP_SHARED_SECRET is legacy-only.",
    );
  }
  if (config.acpEnabled && config.acpSharedSecret && (!config.acpAgentSecret || !config.acpReviewerSecret || !config.acpAdapterSecret)) {
    console.warn(
      "[kontrol] warning: KONTROL_ACP_SHARED_SECRET is set and acts as a broad-authority operator credential. " +
        "Prefer the split role secrets: KONTROL_ACP_AGENT_SECRET / KONTROL_ACP_REVIEWER_SECRET / KONTROL_ACP_ADAPTER_SECRET.",
    );
  }

  const moduleBuildMeta = readBuildIdentity(join(dirname(fileURLToPath(import.meta.url)), "build-meta.json"));
  const artifactBuildMeta = deploymentContext.artifactPath
    ? readBuildIdentity(join(deploymentContext.artifactPath, "build-meta.json"))
    : {};
  const buildMeta = moduleBuildMeta.buildId ? moduleBuildMeta : artifactBuildMeta;
  const transports = new Map<string, Transport>();
  const mcpServers = new Map<string, McpServer>();
  const mcpSessions = new Map<string, McpSessionState>();
  // MCP session IDs are transport-scoped and intentionally disposable. This
  // bounded in-memory index retains only trusted identity continuity metadata
  // across a socket loss; it never authorizes, replays, or reuses a transport.
  const logicalContinuity = new LogicalContinuityIndex({
    retentionMs: config.mcpLogicalContinuityRetentionMs,
    onExpire: (identity) => {
      // Trusted direct process sessions outlive an individual transport, but
      // must not outlive the continuity record that authorizes reattachment.
      // Work-session-owned processes use a different owner namespace and are
      // intentionally unaffected by this cleanup.
      void processSessions.terminateByOwner(`logical-client:${identity}`).catch((error) => {
        logEvent(config.logging, "warn", "logical_continuity_process_cleanup_failed", {
          logicalClientId: identity,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
  });
  // A host may reuse one keep-alive socket for hundreds of MCP requests. Keep
  // one close listener per socket, rather than one listener per request, so
  // transport disconnect cancellation cannot grow EventEmitter listeners.
  const socketAbortRegistries = new WeakMap<Socket, {
    controllers: Set<AbortController>;
    onClose: () => void;
  }>();
  const trackSocketAbort = (socket: Socket, controller: AbortController): (() => void) => {
    let registry = socketAbortRegistries.get(socket);
    if (!registry) {
      registry = {
        controllers: new Set<AbortController>(),
        onClose: () => {
          for (const activeController of registry!.controllers) activeController.abort();
          registry!.controllers.clear();
          socketAbortRegistries.delete(socket);
        },
      };
      socketAbortRegistries.set(socket, registry);
      socket.once("close", registry.onClose);
    }
    registry.controllers.add(controller);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      registry!.controllers.delete(controller);
      if (registry!.controllers.size === 0) {
        socket.off("close", registry!.onClose);
        socketAbortRegistries.delete(socket);
      }
    };
  };
  const policyWaiters = createPolicyWaiterRegistry();
  const mcpPolicyWaiters = policyWaiters.waiters;
  let shuttingDown = false;
  const mcpAdmission = new McpAdmission(
    config.mcpMaxInflight,
    config.mcpMaxInflightPerSession,
    config.mcpMaxQueue,
    config.mcpMaxQueuePerSession,
    config.mcpAdmissionDelayMs,
  );
  const mcpWaiterAdmission = new McpAdmission(
    config.mcpMaxWaiters,
    config.mcpMaxWaitersPerSession,
    config.mcpMaxWaiterQueue,
    config.mcpMaxQueuePerSession,
    config.mcpAdmissionDelayMs,
  );
  // P0 resource admission: dedicated, deliberately small pool for Workspace
  // App resource reads (multi-megabyte serializations). Independent of execution and
  // waiter pools in both directions — resource traffic must not starve coding
  // work, and coding traffic must not be able to evict resource reads.
  const mcpResourceAdmission = new McpAdmission(
    config.mcpMaxResourceReads,
    config.mcpMaxResourceReadsPerClient,
    config.mcpMaxResourceReadQueue,
    config.mcpMaxQueuePerSession,
  );
  const expiredMcpOperations = new ExpiredMcpOperationTracker(64, config.mcpOperationCancelGraceMs);
  const operationDiagnostics = new McpOperationDiagnostics();
  const workspaceAppResourceMetrics: WorkspaceAppResourceMetrics = {
    currentHashed: 0,
    previousHashed: 0,
    staleHashMisses: 0,
    openAiCompatibility: 0,
    legacyKontrol: 0,
    devDesktopMigration: 0,
    servedTotal: 0,
    lastDurationMs: 0,
    maxDurationMs: 0,
    admissionRejections: 0,
    serializationFailures: 0,
    compressionFailures: 0,
    transmissionFailures: 0,
    active: 0,
    maxActive: 0,
    lastWireBytes: 0,
    lastEventLoopDelayMs: 0,
    maxEventLoopDelayMs: 0,
    cacheEntries: 0,
    cacheBytes: 0,
    maxCacheEntries: 0,
    maxCacheBytes: 0,
    initialBuildDurationMs: 0,
    lastSerializationDurationMs: 0,
    maxSerializationDurationMs: 0,
  };
  const workspaceAppResources = createWorkspaceAppResourceServer(config, workspaceAppResourceMetrics, mcpResourceAdmission);
  const serveWorkspaceAppResource = workspaceAppResources.serve;
  // ONE shared DB handle for every manager + the review workflow service, so the
  // workflow can commit state + event log in a SINGLE transaction (P1 #15).
  // P0.3 & Gate-2 production-copy migration finding: open and migrate the
  // database WITH the entrypoint-resolved deployment context BEFORE deriveAuth()
  // initializes SqliteOAuthStore, otherwise OAuth-mode upgrades from an older
  // schema fail closed in SqliteOAuthStore before deployment authority runs.
  const db: DatabaseHandle = openDatabase(config.stateDir, {
    deploymentId: deploymentContext.deploymentId,
    expectedSchemaVersion: deploymentContext.expectedSchemaVersion,
    expectedBuildId: deploymentContext.expectedBuildId ?? (buildMeta.buildId ? brandBuildId(buildMeta.buildId) : undefined),
    stateAccess: config.stateAccess,
  });
  // K-REV-013: instance-scoped authority bus — the OAuth provider publishes
  // committed changes through it and the MCP lifecycle subscribes on it. Two
  // server instances in one process never observe each other.
  const oauthAuthorityBus = createOAuthAuthorityBus();
  let oauthEnabled: boolean;
  let oauthProvider: ReturnType<typeof deriveAuth>["oauthProvider"];
  let bearerAuth: ReturnType<typeof deriveAuth>["bearerAuth"];
  let publicBearerAuth: ReturnType<typeof deriveAuth>["publicBearerAuth"];
  let resourceServerUrl: ReturnType<typeof deriveAuth>["resourceServerUrl"];
  let oauthRouter: ReturnType<typeof deriveAuth>["oauthRouter"];
  let app: ReturnType<typeof createHttpApp>["app"];
  try {
    ({ oauthEnabled, oauthProvider, bearerAuth, publicBearerAuth, resourceServerUrl, oauthRouter } = deriveAuth(config, oauthAuthorityBus));
    ({ app } = createHttpApp({ config, oauthProvider, resourceServerUrl, bearerAuth, oauthRouter }));
  } catch (error) {
    db.close();
    throw error;
  }
  // K-WAKE-R4-005, R4-006, R5-005 & K-WAKE-R6-001: Owner-only local HTTP routes.
  // Authenticates strictly via explicitly configured `config.oauth.ownerToken` OR
  // an OAuth access token explicitly carrying `kontrol:owner` AND NO reviewer/worker
  // scopes. Ordinary OAuth reviewer tokens, tunnel/ACP reviewer secrets, external
  // `krv_` tokens, and unsigned principal headers are ALWAYS rejected.
  app.use("/api/reviewer", express.json({ limit: 64 * 1024 }));
  // K-003 path 3: owner fallback approval authority. Wired once the policy
  // engine exists (below); until then the routes report 503 instead of
  // pretending an approval surface exists.
  const ownerApprovalAuthorityRef: {
    current?: {
      config: PolicyToolConfig;
      providePolicyApproval: typeof providePolicyApprovalAuthority;
    };
  } = {};
  // K18-025: lazily-resolved holder for the mutation receipt store created
  // later in startup; owner-approval decision idempotency reads through it.
  const mutationReceiptsRef: { current: ReturnType<typeof createMutationReceiptStore> | undefined } = { current: undefined };
  // K20-R2: the CURRENT candidate build identity, resolved before the owner
  // route mounts so promotion/admission binding is available at mount time.
  const mountedBuildId = buildMeta.buildId ?? deploymentContext.expectedBuildId ?? config.expectedBuildId;
  mountReviewerAdminRoutes(app, {
    db,
    config,
    currentBuildId: mountedBuildId,
    policyApprovalAuthorityRef: ownerApprovalAuthorityRef,
    // Created later in startup; resolved lazily at request time.
    get mutationReceipts() {
      return mutationReceiptsRef.current;
    },
    authenticateOwner: async (req) => {
      const authHeader = req.header("authorization")?.trim() ?? "";
      if (!authHeader.startsWith("Bearer ")) return undefined;
      const token = authHeader.slice("Bearer ".length).trim();
      if (!token || token.startsWith("krv_")) return undefined;
      const expectedOwnerToken = config.oauth.ownerToken?.trim() ?? "";
      if (expectedOwnerToken && token.length === expectedOwnerToken.length) {
        const a = Buffer.from(token, "utf8");
        const b = Buffer.from(expectedOwnerToken, "utf8");
        if (timingSafeEqual(a, b)) {
          return { principalId: "owner" };
        }
      }
      if (oauthProvider) {
        try {
          const verified = await oauthProvider.verifyAccessToken(token);
          const scopes = Array.isArray(verified?.scopes) ? verified.scopes : [];
          const hasOwnerAdminScope = scopes.includes("kontrol:owner");
          const hasRestrictedScope = scopes.some((s) =>
            s === "kontrol:review"
            || s === "kontrol:external_reviewer"
            || s === "kontrol:approve"
            || s === "kontrol:mission"
            || s === "kontrol:dispatch",
          );
          if (verified && verified.clientId && hasOwnerAdminScope && !hasRestrictedScope) {
            return { principalId: "owner" };
          }
        } catch {
          return undefined;
        }
      }
      return undefined;
    },
  });
  const ownerOutboxRef: { current?: Pick<ReturnType<typeof createDispatchOutbox>, "enqueue"> } = {};
  const ownerEventStoreRef: { current?: Pick<ReturnType<typeof createEventStore>, "appendEvent"> } = {};
  // K20-R2 & R22-008: owner administration for provider installation promotion/revocation
  // and MCP Events recipient delivery inspection / operator targeted retry recovery.
  mountProviderInstallationAdminRoutes(app, {
    db,
    config,
    currentBuildId: mountedBuildId,
    outboxRef: ownerOutboxRef,
    eventStoreRef: ownerEventStoreRef,
    authenticateOwner: async (req) => {
      const authHeader = req.header("authorization")?.trim() ?? "";
      if (!authHeader.startsWith("Bearer ")) return undefined;
      const token = authHeader.slice("Bearer ".length).trim();
      if (!token || token.startsWith("krv_")) return undefined;
      const expectedOwnerToken = config.oauth.ownerToken?.trim() ?? "";
      if (expectedOwnerToken && token.length === expectedOwnerToken.length) {
        const a = Buffer.from(token, "utf8");
        const b = Buffer.from(expectedOwnerToken, "utf8");
        if (timingSafeEqual(a, b)) {
          return { principalId: "owner" };
        }
      }
      return undefined;
    },
  });
  const goalStore = createGoalStore(db);
  if (config.peer) restorePeerWorktreeOwners(config.stateDir);
  const qualificationEvidence = new McpQualificationEvidenceJournal(db.sqlite);
  const mutationReceipts = createMutationReceiptStore(db, {
    runtimeGenerationId: config.launchGenerationId,
    ...(config.launchGenerationId
      ? { isGenerationAlive: createRuntimeLockGenerationLiveness(config.stateDir, config.launchGenerationId) }
      : {}),
  });
  mutationReceiptsRef.current = mutationReceipts;
  // K19-015: settle owner-decision mutation receipts stranded pending by a
  // crash before the atomic decision+receipt transaction. The durable
  // approval state is authoritative; the decision is never re-executed.
  try {
    const reconciledDecisions = reconcileOwnerDecisionReceipts(db, mutationReceipts);
    if (reconciledDecisions > 0) {
      console.warn(`[kontrol] reconciled ${reconciledDecisions} stranded owner-decision mutation receipt(s) at startup`);
    }
  } catch (error) {
    console.warn(`[kontrol] owner-decision receipt reconciliation failed: ${error instanceof Error ? error.message : String(error).slice(0, 200)}`);
  }
  const workspaceStore = createWorkspaceStore(db);
  const workspaces = new WorkspaceRegistry(config, workspaceStore);
  const reviewCheckpoints = createReviewCheckpointManager({
    snapshotStoreRoot: join(config.stateDir, "workspace-snapshots"),
    snapshotLimits: {
      // P1.5: operator overrides for capture admission; unset values fall
      // back to the store's bounded defaults (never unbounded).
      ...(config.fsSnapshot.maxFiles !== undefined && { maxFiles: config.fsSnapshot.maxFiles }),
      ...(config.fsSnapshot.maxBytes !== undefined && { maxBytes: config.fsSnapshot.maxBytes }),
      ...(config.fsSnapshot.maxFileBytes !== undefined && { maxFileBytes: config.fsSnapshot.maxFileBytes }),
    },
    // P1.6: operator-extended exclusion list, added to the defaults.
    excludedDirectories: config.fsSnapshot.excludedDirectories,
    mutationProvenanceSqlite: db.sqlite,
  });
  const agentPtyBindings = createAgentPtyBindingStore(db.sqlite);
  const staleAgentPtyBindings = agentPtyBindings.markUnresolvedLost();
  removeStaleAgentPtyReviewCredentials(config.stateDir);
  if (staleAgentPtyBindings > 0) {
    console.warn(`[kontrol] marked ${staleAgentPtyBindings} prior agent PTY binding(s) lost during startup reconciliation`);
  }
  const processSessions = new ProcessSessionManager({
    childEnvironmentAllowlist: config.childEnvironmentAllowlist,
    agentPtyBindings,
    // P1 #14: operator-tunable resource controls; manager applies defaults
    // for anything unset.
    ...(config.processMaxRunning !== undefined && { maxRunningProcesses: config.processMaxRunning }),
    ...(config.processMaxRunningPerOwner !== undefined && { maxRunningProcessesPerOwner: config.processMaxRunningPerOwner }),
    ...(config.processIdleTimeoutMs !== undefined && { idleTimeoutMs: config.processIdleTimeoutMs }),
    ...(config.processMaxRuntimeMs !== undefined && { maxRuntimeMs: config.processMaxRuntimeMs }),
    ...(config.processMaxBufferCharacters !== undefined && { maxBufferCharacters: config.processMaxBufferCharacters }),
    ...(config.processReaperIntervalMs !== undefined && { reaperIntervalMs: config.processReaperIntervalMs }),
  });

  const sessionLifecycle = createMcpSessionLifecycle({
    config,
    cancelPolicyWaitersForSession: (sessionId, requestId) => policyWaiters.cancelForSession(sessionId, requestId),
    mcpSessions,
    transports,
    mcpServers,
    logicalContinuity,
    processSessions,
    workspaceAppResourceMetrics,
    isDurableWorkerSessionActive: (state) => {
      if (!state.durableWorkerSession || !state.workSessionId) return state.durableWorkerSession;
      const workSession = workSessions.get(state.workSessionId);
      return workSession?.lifecycle === "active_worker" || workSession?.status === "resuming";
    },
    clearWorkspaceSessionState: (sessionId) => workspaces.clearSessionState(sessionId),
    // K-REV-023: independent delivery fencing — terminate live responses and
    // (as last resort) destroy sockets without depending on transport.close().
    forceTerminateSessionResponses: (sessionId) => forceTerminateSessionResponses(sessionId),
    forceDestroySessionSockets: (sessionId) => forceDestroySessionSockets(sessionId),
  });
  // K-REV-001/002/008/009: committed OAuth authority changes force-terminate
  // only the sessions whose authority is actually affected. Matching is
  // precise per change kind — exact token fingerprint for single-token
  // revocation, client-wide for client revocation, and effective-scope
  // evaluation for ceiling narrowing (still-authorized sessions survive).
  const unsubscribeOAuthInvalidation = oauthAuthorityBus.subscribe((change) => {
    const affected = new Set(change.clientIds);
    sessionLifecycle.invalidateOAuthSessions((state) => {
      const authority = state.revocableAuthority;
      if (!authority?.oauthClientId) return false;
      if (!affected.has(authority.oauthClientId)) return false;
      if (change.kind === "client_revoked") return true;
      if (change.kind === "token_revoked") {
        // K-REV-020: match against per-surface entries. A stream admitted
        // under token B dies when B is revoked even though the session was
        // initialized with A. Legacy sessions with an empty registry fall
        // back to the initializing fingerprint so authority loss never fails
        // open.
        if (state.activeAuthoritySurfaces.size > 0) {
          return change.accessTokenSha256 !== undefined
            && [...state.activeAuthoritySurfaces.values()].some(
              (surface) => surface.credentialFingerprint === change.accessTokenSha256,
            );
        }
        return authority.accessTokenSha256 === undefined
          || authority.accessTokenSha256 === change.accessTokenSha256;
      }
      // scope_ceiling_narrowed: K-REV-020 — evaluate each LIVE surface's own
      // granted scopes against the new ceiling. A surface whose scopes are
      // entirely inside the ceiling survives; a surface with withdrawn
      // permissions terminates.
      //
      // K-REV-026 — SUPPORTED CONSERVATIVE TRANSPORT CONTRACT (documented,
      // not an implementation accident): an MCP session shares ONE HTTP
      // transport across all its concurrent request/stream surfaces. When
      // any live surface loses authority, the whole transport terminates.
      // This is exact per-surface AUTHORITY matching (a sibling credential
      // in a DIFFERENT session is never collateral), but deliberately NOT
      // per-surface physical termination. Clients reconnect and re-admit
      // their still-authorized surfaces under a fresh session/credential
      // (the ordinary reconnect path). Precision of authority never claims
      // surgical survival of sibling surfaces on the SAME transport.
      if (!change.narrowedScopes || change.narrowedScopes.length === 0) return true;
      const ceiling = new Set(change.narrowedScopes);
      const surfaces = [...state.activeAuthoritySurfaces.values()];
      if (surfaces.length === 0) {
        // Legacy: fall back to the session's admitted scopes.
        if (!authority.oauthScopes || authority.oauthScopes.length === 0) return true;
        return !authority.oauthScopes.every((scope) => ceiling.has(scope));
      }
      return surfaces.some((surface) => {
        if (surface.grantedScopes.length === 0) return true;
        return !surface.grantedScopes.every((scope) => ceiling.has(scope));
      });
    }, `oauth_${change.kind}`);
  });
  const {
    recordMcpTiming,
    recordPhaseTiming,
    recordMcpCapacityRejection,
    mapNumberCounts,
    mcpSseDiagnostics,
    mcpTimingDiagnostics,
    sessionWindowMetrics,
    recordMcpSessionEnd,
    recordMcpSessionCreated,
    recordMcpWindowEvent,
    mcpSessionReuseMetrics,
    estimateMcpSessionMemoryCost,
    getMemoryPressureState,
    finalizeMcpSession,
    reapIdleMcpSessions,
  } = sessionLifecycle;
  const mcpSessionMetrics = sessionLifecycle.metrics;
  const mcpCapacityRejectionsByTool = sessionLifecycle.capacityRejectionsByTool;
  const mcpCapacityRejectionsByWeight = sessionLifecycle.capacityRejectionsByWeight;

  // K-WAKE-R11-001: Resolve complete server-owned runtime qualification authority
  // BEFORE constructing `RuntimeQualificationReceiptStore` so buildId, dynamic
  // toolSurfaceVersion, candidateContentSha256, and stateDir are ALWAYS enforced.
  const effectiveBuildId = mountedBuildId;
  const currentToolSurfaceVersion = () => readMcpToolSurface().version;
  const runtimeQualificationAuthority = resolveRuntimeQualificationAuthority({
    stateDir: config.stateDir,
    buildId: effectiveBuildId,
    candidateContentSha256: buildMeta.contentSha256,
    getToolSurfaceVersion: currentToolSurfaceVersion,
    executionMode: "deployment_qualification",
  });
  const qualificationReceipts = new RuntimeQualificationReceiptStore(db.db, runtimeQualificationAuthority);
  const currentWebUiSubjectMaterial = (
    provider?: string,
    workspaceSessionId?: string,
    options?: {
      conversationMode?: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation";
      settlementMode?: "reviewer_only" | "delivery_scoped_client";
      returnPathPrincipalId?: string;
      connectorIdentity?: string;
    },
  ) => readCurrentWebUiSubjectMaterial(db.sqlite, {
    buildId: effectiveBuildId ?? "unknown",
    toolSurfaceVersion: currentToolSurfaceVersion(),
    ...(provider ? { provider } : {}),
    ...(options?.conversationMode ? { conversationMode: options.conversationMode } : {}),
    ...(options?.settlementMode ? { settlementMode: options.settlementMode } : {}),
    ...(options?.returnPathPrincipalId ? { returnPathPrincipalId: options.returnPathPrincipalId } : {}),
    ...(options?.connectorIdentity ? { connectorIdentity: options.connectorIdentity } : {}),
    configuredProfileId: config.webuiBrowserProfileId,
    ...(workspaceSessionId ? { workspaceSessionId } : {}),
  });
  const currentWebUiSubjectFingerprint = (
    provider?: string,
    workspaceSessionId?: string,
    options?: {
      conversationMode?: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation";
      settlementMode?: "reviewer_only" | "delivery_scoped_client";
      returnPathPrincipalId?: string;
      connectorIdentity?: string;
    },
  ) => {
    if (!effectiveBuildId) return undefined;
    return deriveWebUiSubjectFingerprint(currentWebUiSubjectMaterial(provider, workspaceSessionId, options));
  };
  const currentApprovalSubjectFingerprint = () => {
    if (!effectiveBuildId) return undefined;
    const webuiMat = currentWebUiSubjectMaterial();
    return deriveApprovalSubjectFingerprint({
      buildId: effectiveBuildId,
      toolSurfaceVersion: currentToolSurfaceVersion(),
      workspaceAppBuildId: buildMeta.workspaceAppBuildId,
      browserAuthRevision: webuiMat.browserAuthRevision,
    });
  };

  let webuiToolSurfaceAuthorityRef: import("./webui/tool-surface-authority.js").WebUiToolSurfaceAuthority | undefined;
  const readinessDeps = {
    config,
    databaseProbe: () => {
      const databaseProbe = db.sqlite.prepare("select 1 as ok").get() as { ok?: number } | undefined;
      if (databaseProbe?.ok !== 1) throw new Error("database probe failed");
    },
    schemaVersion: () => {
      const schema = db.sqlite.prepare("select max(version) as v from kontrol_schema_migrations").get() as { v?: number } | undefined;
      return Number(schema?.v ?? 0);
    },
    admissionRecoveryHealth: () => getAdmissionRecoveryHealth(db),
    schemaContract: () => {
      const contract = inspectDatabaseSchemaContract(db.sqlite, { deployedBuildId: buildMeta.buildId });
      return {
        ok: contract.ok,
        detail: `expectedVersion=${contract.expectedVersion}; deployedBuildId=${contract.deployedBuildId ?? "unknown"}; missing=${JSON.stringify(contract.missing)}`,
      };
    },
    executionAdmissionStats: () => mcpAdmission.getStats(),
    workspaceRegistryInitialized: () => Boolean(workspaces && workspaceStore),
    reviewSubsystemInitialized: () => Boolean(reviewWorkflow && workSessions && eventStore),
    acpDispatcherInitialized: () => Boolean(dispatcher),
    buildId: () => buildMeta.buildId,
    listAgents: () => agentRegistry.listAll(),
    probeAgentDispatchability: createCachedAgentDispatchabilityProbe(async (url) => {
      const evidence = await probeAgent(url, config.acpAdapterSecret);
      return {
        dispatchable: evidence.healthy,
        checkedAt: evidence.checkedAt,
        failureCategory: evidence.failureCategory,
        executionCapabilities: Object.entries(evidence.executionCapabilities ?? {})
          .filter(([, capability]) => capability && typeof capability === "object" && !Array.isArray(capability)
            && (capability as Record<string, unknown>).supported === true)
          .map(([name]) => name),
      };
    }),
    inspectWebUiTransportReadiness: () => {
      const resolved = webuiProjectService.resolveBrowserProfile(undefined, { requireAuthenticated: false });
      return {
        browserControllerAvailable: Boolean(reviewBrowserController),
        projectAdapterAvailable: webuiProjectService.hasBrowserAdapter,
        defaultBrowserProfileConfigured: Boolean(config.webuiBrowserProfileId),
        defaultBrowserProfileExists: resolved.ok,
        defaultBrowserProfileAuthState: resolved.ok ? resolved.authState : undefined,
        toolSurfaceAssurance: webuiToolSurfaceAuthorityRef?.checkAssurance() ?? "unknown",
      };
    },
    qualificationCurrent: (args: {
      kind: "webui_round_trip" | "workspace_app_human_control" | "reviewed_task_real_agent";
      buildId: string;
      subjectFingerprint: string;
    }) => Boolean(qualificationReceipts.current({
      kind: args.kind,
      buildId: args.buildId,
      subjectFingerprint: args.subjectFingerprint,
      toolSurfaceVersion: currentToolSurfaceVersion(),
    })),
    webuiQualificationSubjectFingerprint: currentWebUiSubjectFingerprint,
    approvalQualificationSubjectFingerprint: currentApprovalSubjectFingerprint,
    inspectProviderConfigReadiness: () => inspectServerProviderConfigReadiness(config.stateDir),
  };
  let revokeWorkSessionGrants: ((workSessionId: string) => void) | undefined;
  const workSessions = createWorkSessionManager(db, {
    installationId,
    onTerminal: async (workSessionId) => {
      revokeWorkSessionGrants?.(workSessionId);
      await processSessions.terminateByWorkSession(workSessionId);
    },
    onTerminalFailure: (workSessionId, error) => {
      logEvent(config.logging, "error", "work_session_terminal_process_cleanup_failed", {
        workSessionId,
        detail: error instanceof Error ? error.message : String(error),
      });
    },
  });
  const agentRegistry = createAgentRegistryManager(db, { enabled: config.webhookEnabled, allowedHosts: config.webhookAllowedHosts });
  // K-REV-023/B1: proactive worker invalidation. When a run's authority
  // dies (terminal status or attempt supersession), every worker-bound
  // transport for that run's durable work session is force-terminated
  // immediately — the per-request fence (classifyLiveWorkerAttemptClaims)
  // still catches any racing request, but active delivery channels no
  // longer wait for one.
  const rawRegistryUpdateRun = agentRegistry.updateRun.bind(agentRegistry);
  const rawRegistryUpdateRunIfCurrent = agentRegistry.updateRunIfCurrent?.bind(agentRegistry);
  const onWorkerRunAuthorityChange = (runId: string, updates: Partial<PersistentAcpRun>): void => {
    const terminalStatus = typeof updates.status === "string"
      && ["completed", "failed", "cancelled"].includes(updates.status);
    const superseded = typeof updates.attemptNumber === "number" && updates.attemptNumber > 0;
    if (!terminalStatus && !superseded) return;
    const run = agentRegistry.getRun(runId);
    const workSessionId = run?.workSessionId ?? updates.workSessionId;
    if (!workSessionId) return;
    const terminated = sessionLifecycle.invalidateWorkerSessionsForWorkSession(
      workSessionId,
      terminalStatus ? `run_${updates.status}` : "attempt_superseded",
    );
    if (terminated > 0) {
      logEvent(config.logging, "warn", "worker_transport_proactively_invalidated", {
        runId,
        workSessionId,
        terminalStatus: terminalStatus ? updates.status : undefined,
        attemptNumber: updates.attemptNumber,
        sessionsTerminated: terminated,
      });
    }
  };
  agentRegistry.updateRun = ((runId: string, updates: Partial<PersistentAcpRun>) => {
    rawRegistryUpdateRun(runId, updates);
    onWorkerRunAuthorityChange(runId, updates);
  }) as typeof agentRegistry.updateRun;
  if (rawRegistryUpdateRunIfCurrent) {
    agentRegistry.updateRunIfCurrent = ((runId: string, expected: { status: string; attemptNumber: number }, updates: Partial<PersistentAcpRun>) => {
      const applied = rawRegistryUpdateRunIfCurrent(runId, expected, updates);
      if (applied) onWorkerRunAuthorityChange(runId, updates);
      return applied;
    }) as typeof agentRegistry.updateRunIfCurrent;
  }
  // Seed the well-known WebUI presentation/delivery adapter entry; reviewer
  // actions submitted through WebUI execute under authenticated reviewer
  // authority (never by virtue of the UI transport itself).
  agentRegistry.ensure({
    name: "webui",
    url: "ui://kontrol/workspace-app.html",
    description: "Kontrol review WebUI — an optional presentation and delivery surface through which authenticated designated reviewers inspect submissions and record bounded review decisions.",
    role: "reviewer",
    tags: ["webui", "reviewer"],
    ttlSeconds: 60 * 60 * 24 * 365,
  });
  const eventStore = createEventStore(db, recordPhaseTiming);
  const continuationManager = createContinuationManager(db);
  const dispatchOutbox = createDispatchOutbox(db);
  ownerEventStoreRef.current = eventStore;
  ownerOutboxRef.current = dispatchOutbox;
  const scheduledJobs = createScheduledJobStore(db, dispatchOutbox);
  // Single authoritative runtime WebUI provider registry shared across browser
  // control, route validation, Project service, bootstrap, readiness, and bridge.
  const webuiProviders = createDefaultWebUiProviderRegistry();
  const reviewBrowserController = createReviewerBrowserController({
    database: db,
    stateDir: config.stateDir,
    dispatchOutbox,
    providers: webuiProviders,
    chromePath: config.reviewBrowserChromePath,
    attachUserDataDir: config.reviewBrowserAttachUserDataDir,
  });
  const reviewRoutes = createReviewRouteStore(db, {
    onEvent: (type, sessionId, payload) => {
      const event = eventStore.appendEvent({ type, sessionId, payload }, { publish: false });
      eventStore.publishEvents([event]);
    },
    installationId,
    providers: webuiProviders,
    // K19-007: replacement obligations get their dedicated
    // reviewer.replacement.ready dispatch event transactionally.
    dispatchOutbox,
  });
  const reviewThreads = createReviewThreadStore(db, { installationId });
  const reviewBrowserJobs = createReviewerJobStore(db, {
    onEvent: (type, sessionId, payload) => {
      const event = eventStore.appendEvent({ type, sessionId, payload }, { publish: false });
      eventStore.publishEvents([event]);
    },
    onSupervisorAttemptClaimed: (decisionId) => {
      createSupervisorModelDecisionStore(db).recordAttemptStart(decisionId);
    },
  });
  let approvalAttentionDispatcher: ReturnType<typeof createApprovalAttentionDispatcher> | undefined;
  let approvalRequestsForAttention: ReturnType<typeof createApprovalRequestManager> | undefined;
  // Route pending human approvals on active work-session review threads as
  // non-authoritative `human_approval_notice` packets so the human host knows
  // approval is pending in the Approval Center. Never grants approval authority.
  // Also auto-settle any outstanding notice when the approval resolves so the
  // per-thread active-turn fence is released immediately and fresh tabs close.
  eventStore.subscribeAll((event) => {
    if (event.type === "policy.approval.provided" || event.type === "approval.resolved") {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const approvalId = typeof payload.approvalId === "string" ? payload.approvalId : undefined;
      if (approvalId) {
        approvalAttentionDispatcher?.settle(approvalId);
        try {
          const freshTargets = reviewBrowserJobs.settleForHumanApprovalNotice({ approvalId });
          for (const target of freshTargets) {
            void reviewBrowserController.closeFreshTurnTarget(target.profileId, target.targetId).catch(() => undefined);
          }
        } catch {
          // Best-effort settlement on approval resolution.
        }
      }
      return;
    }
    if (event.type === "recovery.approval.expired") {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      if (typeof payload.approvalId === "string") approvalAttentionDispatcher?.settle(payload.approvalId);
      return;
    }
    if (
      event.type === "policy.approval_resolved"
      || event.type === "approval.resolved"
      || event.type === "policy.approval_expired"
      || event.type === "approval.expired"
      || event.type === "policy.approval_cancelled"
      || event.type === "approval.cancelled"
    ) {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const resolvedApprovalId = typeof payload.approvalId === "string" ? payload.approvalId : undefined;
      if (resolvedApprovalId) {
        try {
          new ReviewerInvocationStore(db).cancelForResource("approval_notice", resolvedApprovalId);
        } catch {
          // Best-effort fencing of obsolete approval-notice invocations.
        }
      }
      return;
    }
    if (event.type !== "policy.approval_requested" && event.type !== "approval.requested") return;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const approvalId = typeof payload.approvalId === "string" ? payload.approvalId : undefined;
    const workSessionId = typeof payload.workSessionId === "string"
      ? payload.workSessionId
      : (typeof event.sessionId === "string" && event.sessionId.startsWith("wsess_") ? event.sessionId : undefined);
    const workspaceSessionId = typeof payload.workspaceSessionId === "string"
      ? payload.workspaceSessionId
      : typeof payload.workspaceId === "string" ? payload.workspaceId : undefined;
    if (!approvalId || !workspaceSessionId) return;
    if (!workSessionId) {
      approvalAttentionDispatcher?.enqueue(approvalRequestsForAttention?.get(approvalId));
      return;
    }
    try {
      const route = reviewRoutes.getRouteBySession(workSessionId);
      if (!route || route.status !== "active") return;
      // K-WAKE-R4-004 & K-WAKE-R6-006: External reviewer approval-notice admission
      // runs BEFORE browser-thread requirements and persists immutable packetSha256 at admission.
      if (route.reviewerTransport && !["mcp_app", "native_cdp", "manual"].includes(route.reviewerTransport)) {
        const admittedNotice = createInvocationProtocolPacketReader({ db }).readApprovalNotice({
          resourceId: approvalId,
          protocol: "kontrol.human-approval-notice.v1",
          workSessionId,
          workspaceSessionId,
        });
        if (!admittedNotice.ok) return;
        createReviewerInvocationBroker({
          db,
          invocations: new ReviewerInvocationStore(db),
          dispatchOutbox,
        }).enqueue({
          routeId: route.id,
          routeEpoch: route.routeEpoch,
          resourceKind: "approval_notice",
          resourceId: approvalId,
          resourceRevision: 1,
          workSessionId,
          workspaceSessionId,
          packetSha256: admittedNotice.canonicalPacketSha256,
          protocol: "kontrol.human-approval-notice.v1",
          purpose: "human_approval_notice",
          enrollmentId: route.enrollmentId,
          invocationMode: route.invocationMode ?? deriveInvocationMode(route.reviewerTransport),
          transport: route.reviewerTransport,
          contextPolicy: route.contextPolicy ?? deriveContextPolicyFromRouteMode(route.mode),
        });
        return;
      }
      const thread = reviewThreads.getForRoute(route.id, route.routeEpoch);
      if (!thread || thread.status !== "active") return;
      const queued = reviewThreads.queueHumanApprovalNotice({
        threadId: thread.id,
        approvalId,
        workspaceSessionId,
        workSessionId,
        title: typeof payload.title === "string" ? payload.title : (typeof payload.tool === "string" ? payload.tool : "Pending approval"),
        createdAt: event.createdAt,
      });
      if (queued) {
        // Unified wake event so MCP-App clients immediately drain queued
        // review-thread messages (including human_approval_notice).
        const queuedEvent = eventStore.appendEvent({
          type: "review.thread.delivery_queued",
          sessionId: workSessionId,
          workspaceSessionId,
          payload: {
            threadId: thread.id,
            messageId: queued.id,
            kind: "human_approval_notice",
            approvalId,
          },
        }, { publish: false });
        eventStore.publishEvents([queuedEvent]);
        if (route.deliveryTransport === "native_cdp") {
          dispatchOutbox.enqueue({
            eventType: "reviewer.browser_turn.ready",
            aggregateId: queued.id,
            aggregateRevision: queued.revision,
            payload: {
              messageId: queued.id,
              threadId: thread.id,
              profileId: route.browserProfileId,
              routeEpoch: route.routeEpoch,
              revision: queued.revision,
              conversationPolicy: route.mode === "pinned_conversation" ? "pinned" : "fresh",
            },
          });
        }
      }
    } catch {
      // Attention notice enqueue is best-effort and must never fail approval creation.
    }
  });
  const webuiProjectStore = createWebUiProjectBindingStore(db);
  // Item #7: Transition any expired provisioning leases left behind by a prior crash to `uncertain`.
  webuiProjectStore.reconcileExpiredProvisioning();
  const webuiProjectBrowserAdapter = createWebUiProjectBrowserAdapter(reviewBrowserController);
  const webuiProjectService = createWebUiProjectService({
    database: db,
    store: webuiProjectStore,
    defaultBrowserProfileId: config.webuiBrowserProfileId,
    browserAdapter: webuiProjectBrowserAdapter,
    providers: webuiProviders,
  });
  const webuiReviewBootstrap = createWebUiReviewBootstrap({
    database: db,
    webuiProjectService,
    reviewRoutes,
    reviewThreads,
    reviewBrowserController,
    providers: webuiProviders,
    resolveDefaultReturnPath: (prov) => resolveConfiguredWebUiReturnPath(config, prov),
    resolveDefaultSettlementMode: (prov) => {
      if (config.webuiSettlementMode) return config.webuiSettlementMode;
      const rp = resolveConfiguredWebUiReturnPath(config, prov);
      return rp.authenticatedPrincipalId && rp.connectorIdentity ? "delivery_scoped_client" : undefined;
    },
    checkReturnPathReadiness: ({ provider, settlementMode, purpose, authenticatedPrincipalId, connectorIdentity }) => {
      if (!webuiToolSurfaceAuthorityRef) return { ok: true };
      const requiredProtocolSet = purpose === "supervisor_transport"
        ? ["kontrol.webui-supervisor-decision.v1", "kontrol.webui-agent-message.v1", "kontrol.human-approval-notice.v1"]
        : ["kontrol.review-browser-prompt.v1", "kontrol.webui-agent-message.v1", "kontrol.human-approval-notice.v1"];
      const status = webuiToolSurfaceAuthorityRef.inspectStatus(provider, {
        settlementMode,
        purpose,
        authenticatedPrincipalId,
        connectorIdentity,
        requiredProtocolSet,
      });
      if (status.assurance === "incompatible") {
        return {
          ok: false,
          code: "webui_catalog_incompatible",
          message: `Configured WebUI return path (${connectorIdentity ?? authenticatedPrincipalId ?? settlementMode}) has an incompatible MCP tool catalog for provider "${provider}" (${purpose}).`,
        };
      }
      return { ok: true };
    },
    allowAutoCreateProject: process.env.KONTROL_WEBUI_AUTO_CREATE_PROJECT === "1",
  });
  let reviewerTurnDispatcherRef: { drainOnce: () => Promise<unknown> } | undefined;
  const webuiToolSurfaceAuthority = createWebUiToolSurfaceAuthority({
    stateDir: config.stateDir,
    effectiveBuildId,
    webuiBrowserProfileId: config.webuiBrowserProfileId,
    getMcpSessions: () => mcpSessions.values(),
    hasCurrentWebUiRoundTripReceipt: (currentVersion, provider, receiptOptions) => {
      const webuiSubjectFp = currentWebUiSubjectFingerprint(provider, undefined, receiptOptions ? {
        settlementMode: receiptOptions.settlementMode,
        ...(receiptOptions.settlementMode === "delivery_scoped_client" ? {
          returnPathPrincipalId: receiptOptions.authenticatedPrincipalId,
          connectorIdentity: receiptOptions.connectorIdentity,
        } : {}),
      } : undefined);
      return Boolean(
        effectiveBuildId
        && webuiSubjectFp
        && qualificationReceipts.current({
          kind: "webui_round_trip",
          buildId: effectiveBuildId,
          subjectFingerprint: webuiSubjectFp,
          toolSurfaceVersion: currentVersion,
        }),
      );
    },
    resolveWorkSessionReturnPath: (workSessionId) => {
      const route = reviewRoutes.getRouteBySession(workSessionId);
      if (!route || route.deliveryTransport !== "native_cdp") return undefined;
      const routeProvider = route.webuiProvider ?? "chatgpt";
      const returnPathState = classifyRouteReturnPathState({
        settlementMode: route.settlementMode,
        expectedReturnPathPrincipalId: route.expectedReturnPathPrincipalId,
        expectedConnectorIdentity: route.expectedConnectorIdentity,
        configuredReturnPath: resolveConfiguredWebUiReturnPath(config, routeProvider),
      });
      // P1 (Section 4): Never silently let mutable server config fabricate stronger
      // readiness identity than the route's persisted settlement constraints.
      // Legacy routes lacking persisted return-path identity under a pinned config
      // fail closed until explicitly rebound through an authorized route revision.
      if (returnPathState === "legacy_requires_rebinding") {
        return undefined;
      }
      return resolveReviewReturnPathIdentity({
        provider: routeProvider,
        settlementMode: route.settlementMode,
        purpose: route.purpose,
        ...(route.settlementMode === "delivery_scoped_client" ? {
          authenticatedPrincipalId: route.expectedReturnPathPrincipalId,
          connectorIdentity: route.expectedConnectorIdentity,
        } : {}),
      });
    },
    resolveWorkSessionProvider: (workSessionId) => reviewRoutes.getRouteBySession(workSessionId)?.webuiProvider,
    resolveWorkSessionSettlementMode: (workSessionId) => reviewRoutes.getRouteBySession(workSessionId)?.settlementMode,
    onSurfaceAvailable: () => {
      dispatchOutbox.resumeSuspendedByReason("reviewer.browser_turn.ready", "webui_tool_surface_unavailable");
      void reviewerTurnDispatcherRef?.drainOnce();
    },
  });
  webuiToolSurfaceAuthorityRef = webuiToolSurfaceAuthority;
  const reviewerTurnDispatcher = createReviewerTurnDispatcher({
    outbox: dispatchOutbox,
    jobs: reviewBrowserJobs,
    browser: reviewBrowserController,
    checkToolSurfaceAssurance: webuiToolSurfaceAuthority.checkAssurance,
    requireQualifiedToolSurface: config.deploymentProfile === "webui_supervised",
    isQualificationFixtureWorkSession: (workSessionId) =>
      workSessions.get(workSessionId)?.submittedBy === "webui-qualification",
    checkAdmissionEligibility: (workSessionId) => evaluateAdmissionExecutionEligibility(db, workSessionId),
  });
  reviewerTurnDispatcherRef = reviewerTurnDispatcher;
  reviewerTurnDispatcher.start();
  const reviewerInvocationDispatcher = createReviewerInvocationDispatcher({
    db,
    outbox: dispatchOutbox,
    config,
  });
  reviewerInvocationDispatcher.start();
  // K18-009/K18-010/K19-007: drain durable replacement obligations LIVE.
  // Single-flight: overlapping drains are collapsed; a drain running while
  // unrelated outbox activity fires does NOT consume obligation retry
  // budgets (attempts increment only on real materialization failures).
  // Startup recovery only backstops interrupted obligations — provider
  // switching must not require a restart.
  let replacementDrainInFlight: Promise<unknown> | undefined;
  let replacementDrainQueuedAgain = false;
  const drainReplacementObligationsLive = (): void => {
    if (replacementDrainInFlight) {
      replacementDrainQueuedAgain = true;
      return;
    }
    replacementDrainInFlight = (async () => {
      try {
        // K20-002: deterministic page continuation — a full page means more
        // obligations may remain; keep draining pages until a short page
        // confirms the stream is exhausted (each page is bounded).
        for (let page = 0; page < 100; page++) {
          const result = drainReplacementObligations({ db, dispatchOutbox, reviewRoutes });
          if (result.nextAfterId === undefined) break;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      } catch (error) {
        console.warn(`[kontrol] replacement-obligation drain error: ${error instanceof Error ? error.message : String(error).slice(0, 200)}`);
      } finally {
        // K20-002: await a scheduler tick before clearing the in-flight slot so
        // the wrapper never publishes an already-resolved promise while a
        // queued continuation is still pending, and re-run exactly once when
        // events arrived during the drain.
        const queuedAgain = replacementDrainQueuedAgain;
        replacementDrainQueuedAgain = false;
        await new Promise<void>((resolve) => setImmediate(resolve));
        replacementDrainInFlight = undefined;
        if (queuedAgain) {
          setImmediate(() => drainReplacementObligationsLive());
        }
      }
    })();
  };
  drainReplacementObligationsLive();
  dispatchOutbox.subscribe((event) => {
    // K19-007: the DEDICATED reviewer.replacement.ready event triggers the
    // bounded drain. Unrelated events no longer spin the scan.
    if (event?.eventType === "reviewer.replacement.ready") {
      drainReplacementObligationsLive();
    }
  }, ["reviewer.replacement.ready"]);
  const supervisorRuns = createSupervisorRuns(db);
  const approvalRequests = createApprovalRequestManager(db, {
    directReattachGraceMs: config.policyDirectApprovalReattachGraceMs,
    directToolApprovalTtlMs: config.policyDirectApprovalTtlMs,
  });
  approvalRequestsForAttention = approvalRequests;
  // K-001/K-002/K-004: durable approval-surface evidence + presentation
  // recovery stores, shared by the attention dispatcher, the policy tools'
  // truthful surface projection, and the maintenance re-drive loop.
  const approvalSurfaceEvents = createApprovalSurfaceEventStore(db);
  approvalAttentionDispatcher = createApprovalAttentionDispatcher({
    outbox: dispatchOutbox,
    approvals: approvalRequests,
    events: eventStore,
    presentations: approvalRequests,
    surfaceEvents: approvalSurfaceEvents,
  });
  approvalAttentionDispatcher.reconcile();
  // P1 #23: Periodic maintenance loop (event compaction, approval expiry,
  // mutation-receipt reconciliation, snapshot GC, pin pruning) lives in
  // runtime/maintenance.ts; createServer wires it with the shared managers.
  const maintenance = createMaintenanceCoordinator({
    config,
    db,
    workSessions,
    approvalRequests,
    onApprovalExpired: (approvalId) => approvalAttentionDispatcher?.settle(approvalId),
    presentationRecovery: {
      listRecoveryDue: (now, limit) => approvalRequests.listRecoveryDue(now, limit),
      claimAndRecoverPresentation: (input) => approvalRequests.claimAndRecoverPresentation(input),
      // K17-004: a redriven attempt mints a fresh delivery correlation, so
      // the attention outbox must emit the corresponding bounded
      // presentation-attention event for the SAME approval (deduped by the
      // outbox logical identity) — a database update alone never notifies a
      // live UI that a replacement attempt is available.
      onRedrive: (approvalId) => {
        const request = approvalRequests.get(approvalId);
        if (request) {
          const presentation = approvalRequests.getPresentation(approvalId);
          approvalAttentionDispatcher?.enqueue(request, {
            presentationAttempt: presentation?.recoveryAttempts ?? 0,
          });
        }
      },
    },
    approvalExpiry: (approvalId) => approvalRequests.get(approvalId)?.expiresAt,
    pruneSurfaceEvents: (olderThan) => approvalSurfaceEvents.prune(olderThan),
    eventStore,
    mutationReceipts,
    reviewCheckpoints,
    managedWorktreeGc: () => workspaces.collectRetiredManagedWorktrees(
      (workspaceId) => processSessions.countRunningForWorkspace(workspaceId),
    ),
    admissionRecovery: {
      runPass: () => recoverAbandonedAdmissionReservations({
        db,
        reviewRoutes,
        reviewThreads,
        eventStore,
        maxBatchSize: 50,
      }),
    },
  });
  const maintenanceStats = maintenance.stats;
  const collectFsSnapshotDbRoots = maintenance.collectFsSnapshotDbRoots;
  const missionLedger = createMissionLedger(db);
  const agentMessages = createAgentMessageManager(db);
  const startupRecovery = {
    at: new Date().toISOString(),
    expiredApprovals: 0,
    cancelledApprovals: 0,
    supersededContinuations: 0,
    releasedSupervisorLeases: 0,
    reconciledWorkSessions: 0,
    markedStaleWorkSessions: 0,
    recoveryWork: {
      examinedRows: 0,
      modifiedRows: 0,
      totalDurationMs: 0,
      longestSynchronousSliceMs: 0,
    },
  };
  startupRecovery.releasedSupervisorLeases = supervisorRuns.releaseExpiredClaims();
  const startupReconciliation = createStartupReconciliation({
    config,
    db,
    startupRecovery,
    approvalRequests,
    onApprovalExpired: (approvalId) => approvalAttentionDispatcher?.settle(approvalId),
    workSessions,
    eventStore,
    continuationManager,
    maintenance,
    supervisorRuns,
  });
  const { integrity, databaseIntegrity, terminalWorkSessionStatuses } = startupReconciliation;
  const reviewWorkflow = createReviewWorkflowService({
    workSessions,
    eventStore,
    continuationManager,
    agentRegistry,
    db,
    workspaces,
    reviewCheckpoints,
    missionLedger,
    supervisorRuns,
    dispatchOutbox,
    extraProtectedPaths: config.webuiExtraProtectedPaths,
    reviewRoutes,
    reviewBrowserJobs,
    onBrowserTargetsSettled: async (targets) => {
      for (const target of targets) {
        await reviewBrowserController.closeFreshTurnTarget(target.profileId, target.targetId).catch(() => undefined);
      }
    },
    interruptWorkSessionForCorrection: (workSessionId) => processSessions.interruptWorkSessionForCorrection(workSessionId),
  });
  // F-014 / F-024 / K-REV-085: Resume any durable pending descendant cancellation intents on startup.
  // Only pre-v146 isolated test DBs lacking `work_session_cancellation_intents` may ignore this;
  // real SQLite failures MUST surface visibly in startupRecovery diagnostics and server logs.
  try {
    const reconciledIntents = reviewWorkflow.reconcileCancellationIntents?.() ?? 0;
    (startupRecovery as { reconciledCancellationIntents?: number }).reconciledCancellationIntents = reconciledIntents;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no such table:\s*work_session_cancellation_intents\b/i.test(msg)) {
      (startupRecovery as {
        cancellationReconciliationFailed?: boolean;
        cancellationReconciliationError?: string;
      }).cancellationReconciliationFailed = true;
      (startupRecovery as {
        cancellationReconciliationError?: string;
      }).cancellationReconciliationError = msg;
      console.error(`[kontrol] startup cancellation intent reconciliation failed: ${msg}`);
    }
  }
  // Shared live-waiter registry: the singleton dispatcher and every MCP client
  // consult the SAME instance, so a parked agent suppresses duplicate dispatch
  // regardless of which client connection owns the worker.
  const liveWaitersMap = new Map<string, Set<string>>();
  const liveWaiters: LiveWaiterRegistry = {
    add(id: string) {
      const waiterId = `waiter_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const set = liveWaitersMap.get(id) ?? new Set<string>();
      set.add(waiterId);
      liveWaitersMap.set(id, set);
      return waiterId;
    },
    remove(id: string, waiterId?: string) {
      const set = liveWaitersMap.get(id);
      if (!set) return false;
      if (waiterId) set.delete(waiterId);
      else set.clear();
      const empty = set.size === 0;
      if (empty) liveWaitersMap.delete(id);
      return empty;
    },
    has(id: string) { return (liveWaitersMap.get(id)?.size ?? 0) > 0; },
  };
  const grantStore = createSqliteGrantStore(db);
  const policyEngine = createPolicyEngine(config.policy, grantStore, approvalRequests, {
    directReattachGraceMs: config.policyDirectApprovalReattachGraceMs,
  });
  revokeWorkSessionGrants = (workSessionId) => policyEngine.revokeScope("work_session", workSessionId);
  // Reconcile grants created by an older process that terminated before its
  // lifecycle callback ran (paged in src/server/startup-recovery.ts).
  startupReconciliation.reconcileTerminalGrants(policyEngine);
  const policyEnforcer = createPolicyEnforcer(policyEngine, eventStore, {
    timeoutMs: config.policyApprovalTimeoutMs,
    directApprovalTtlMs: config.policyDirectApprovalTtlMs,
  });
  // K-003 path 3: the owner HTTP fallback settles approvals through the SAME
  // authority module as the MCP tools. Owner-token identity, reviewer role,
  // no connection context; every validation and gate inside the authority
  // module still applies.
  ownerApprovalAuthorityRef.current = {
    config: {
      db,
      eventStore,
      policyEngine,
      approvalRequests,
      principalRole: "reviewer",
      principalId: "owner",
      ownerContextId: "v2:principal:owner",
      // A-002: the owner fallback is a GENUINE reviewer surface. Its
      // authority derives per request through resolvePolicyReviewerAuthority
      // from THIS connection context: an authenticated owner principal with
      // the explicit global-recovery capability (owner administers their own
      // machine). It is NOT a bypass: option validation, ownership via
      // global-recovery rules, and the presentation gate all still apply.
      connectionContext: {
        authenticatedPrincipalId: "owner",
        globalRecoveryCapability: true,
      },
      mutationReceipts,
      requireApprovalPresentation: config.approvalPresentationEnforcement,
      approvalAttentionTargets: approvalAttentionDispatcher,
      approvalSurfaceEvents,
    },
    providePolicyApproval: providePolicyApprovalAuthority,
  };

  // P1 #7: pass the parsed trusted-proxy spec straight to Express. A hop
  // count ("1") or "loopback" scopes forwarded-header trust precisely;
  // undefined leaves Express's default (no proxy trusted).
  mountWorkspaceAppAssets(app);
  app.get("/healthz", (_req, res) => healthz(res));

  // Core readiness is used while KONTROL is starting before adapters register.
  app.get("/core-readyz", async (_req, res) => sendReadiness(res, await readinessChecks(readinessDeps, _req, false), policyCanAsk(config.policy)));
  // Strict readiness is the operational contract used by the tunnel and the
  // persistent supervisor. It must fail when a required worker disappears.
  app.get("/readyz", async (req, res) => sendReadiness(res, await readinessChecks(readinessDeps, req, true), policyCanAsk(config.policy)));

  // P2: Warn about low reuse using a rolling rate, not only a raw creation
  // count. A client creating one session per tool call is operationally
  // different from a healthy reusable session that happens to be busy.
  const mcpSessionChurnTimer = setInterval(() => {
    const window = sessionWindowMetrics(60_000);
    if (window.sessionsCreated > 10 || (window.toolCalls > 0 && window.sessionsPerToolCall >= 0.75)) {
      logEvent(config.logging, "warn", "mcp_session_reuse_low", {
        ...window,
        logicalClientsRetained: mcpSessionMetrics.clients.size,
        retiredClientMetricRows: mcpSessionMetrics.retiredClientCount,
        retainedHistoricalClientMetricRows: mcpSessionMetrics.retainedHistoricalClientCount,
      });
    }
  }, 60_000);
  mcpSessionChurnTimer.unref?.();

  // P1 #23 / P1 #50: Protect /diagnostics — loopback-only AND require an
  // explicit admin credential. Disabled diagnostics are not an accidental
  // unauthenticated information endpoint.
  // P0 #2: Snapshot store telemetry for /diagnostics. This bug reached 40 GB
  // because there was no signal that the store was expanding; surface counts,
  // bytes and GC progress so a runaway store is visible.
  // The accounting projection is a full manifest/blob directory walk, so it is
  // cached and refreshed single-flight in the background: a diagnostics call
  // must never hold the HTTP response for a full store scan (that hung the
  // beta soak's SSE probe and every external qualification probe for the
  // scan's entire duration). Callers get the last computed projection
  // immediately and a bounded first-computation wait.
  const SNAPSHOT_ACCOUNTING_TTL_MS = 60_000;
  const SNAPSHOT_ACCOUNTING_FIRST_COMPUTATION_WAIT_MS = 5_000;
  let snapshotAccountingCache: { value: Record<string, unknown>; computedAt: number } | undefined;
  let snapshotAccountingRefresh: Promise<void> | undefined;
  const computeSnapshotAccounting = async (): Promise<void> => {
    try {
      const store = reviewCheckpoints.getSnapshotStore();
      const accounting = await store.storageAccounting(collectFsSnapshotDbRoots);
      const runtimeStats = store.getStoreStatsForMetrics();
      const reachableBlobs = accounting.blobs.counts.live;
      const reachableBytes = accounting.blobs.bytes.live;
      snapshotAccountingCache = {
        computedAt: Date.now(),
        value: {
          accounting,
          blobs: accounting.blobs.total,
          blobBytes: accounting.blobs.totalBytes,
          manifests: accounting.manifests.total,
          retainedManifests: accounting.manifests.retainedLive + accounting.manifests.retainedTerminal,
          reachableBlobs,
          reachableBytes,
          orphanEstimate: Math.max(0, accounting.blobs.total - reachableBlobs),
          orphanBytesEstimate: Math.max(0, accounting.blobs.totalBytes - reachableBytes),
          stagingBytes: accounting.staging.bytes,
          activeCaptures: runtimeStats.activeCaptures,
          lastGcStartedAt: runtimeStats.lastGcStartedAt,
          lastGcCompletedAt: runtimeStats.lastGcCompletedAt,
          lastGcReclaimedBlobs: runtimeStats.lastGcReclaimedBlobs,
          lastGcReclaimedBytes: runtimeStats.lastGcReclaimedBytes,
        },
      };
    } catch (error) {
      snapshotAccountingCache = {
        computedAt: Date.now(),
        value: { error: error instanceof Error ? error.message : String(error) },
      };
    }
  };
  const snapshotStoreDiagnostics = async (): Promise<Record<string, unknown>> => {
    const cached = snapshotAccountingCache;
    if (cached && Date.now() - cached.computedAt < SNAPSHOT_ACCOUNTING_TTL_MS) {
      return { ...cached.value, accountingAgeMs: Date.now() - cached.computedAt };
    }
    if (!snapshotAccountingRefresh) {
      snapshotAccountingRefresh = computeSnapshotAccounting().finally(() => {
        snapshotAccountingRefresh = undefined;
      });
    }
    const refresh = snapshotAccountingRefresh;
    if (refresh) {
      // Only the first computation waits, and only briefly; a scan that
      // outlives the wait answers from the cache on a later call.
      await Promise.race([
        refresh.catch(() => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, SNAPSHOT_ACCOUNTING_FIRST_COMPUTATION_WAIT_MS);
          timer.unref?.();
        }),
      ]);
    }
    const value = snapshotAccountingCache;
    if (value) return { ...value.value, accountingAgeMs: Date.now() - value.computedAt };
    return { available: false, computing: true };
  };
  const supervisorWake = (workSessionId: string): void => {
    supervisorRuntime?.wake(workSessionId);
  };
  const mcpConnectionMetrics = {
    unknownSessionRequests: 0,
    freshInitializations: 0,
    reconnectAttempts: 0,
    reconnects: 0,
    watcherRequests: 0,
    watcherCompletions: 0,
    watcherAborts: 0,
    responseChannelClosures: 0,
    explicitDeletes: 0,
    admissionExhaustions: 0,
    stalledSseWriters: 0,
    transportClosures: 0,
    events: {} as Record<string, number>,
    byGeneration: {} as Record<string, Record<string, number>>,
    byTransport: {} as Record<string, Record<string, number>>,
    timeline: [] as Array<Record<string, unknown>>,
  };
  const recordMcpConnectionEvent = (event: { kind: string; sessionId?: string; requestId?: string; operationId?: string; requestKind?: string; toolName?: string; failureClass?: string; durationMs?: number }): void => {
    const kind = event.kind;
    mcpConnectionMetrics.timeline.push({
      at: new Date().toISOString(),
      kind,
      generationId: config.launchGenerationId || "unknown-generation",
      ...(event.sessionId ? { sessionIdPrefix: sessionIdPrefix(event.sessionId) } : {}),
      ...(event.requestId ? { requestId: event.requestId } : {}),
      ...(event.operationId ? { operationId: event.operationId } : {}),
      ...(event.requestKind ? { requestKind: event.requestKind } : {}),
      ...(event.toolName ? { toolName: event.toolName } : {}),
      ...(event.failureClass ? { failureClass: event.failureClass } : {}),
      ...(event.durationMs !== undefined ? { durationMs: Math.max(0, event.durationMs) } : {}),
    });
    if (mcpConnectionMetrics.timeline.length > 500) mcpConnectionMetrics.timeline.splice(0, mcpConnectionMetrics.timeline.length - 500);
    mcpConnectionMetrics.events[kind] = (mcpConnectionMetrics.events[kind] ?? 0) + 1;
    const generation = config.launchGenerationId || "unknown-generation";
    const transport = event.sessionId ? (sessionIdPrefix(event.sessionId) ?? "sessionless") : "sessionless";
    const increment = (groups: Record<string, Record<string, number>>, key: string): void => {
      if (!groups[key] && Object.keys(groups).length >= 200) delete groups[Object.keys(groups)[0]];
      const bucket = groups[key] ?? (groups[key] = {});
      bucket[kind] = (bucket[kind] ?? 0) + 1;
      if (event.requestKind) {
        const requestKey = `${kind}:${event.requestKind}`;
        bucket[requestKey] = (bucket[requestKey] ?? 0) + 1;
      }
      if (event.durationMs !== undefined) {
        const durationKey = `${kind}:durationMsTotal`;
        bucket[durationKey] = (bucket[durationKey] ?? 0) + Math.max(0, event.durationMs);
      }
    };
    increment(mcpConnectionMetrics.byGeneration, generation);
    increment(mcpConnectionMetrics.byTransport, transport);
    if (kind === "watcher_started") mcpConnectionMetrics.watcherRequests++;
    if (kind === "reconnect_attempt") mcpConnectionMetrics.reconnectAttempts++;
    if (kind === "watcher_completed") mcpConnectionMetrics.watcherCompletions++;
    if (kind === "watcher_aborted") mcpConnectionMetrics.watcherAborts++;
    if (kind === "response_channel_closed") mcpConnectionMetrics.responseChannelClosures++;
    if (kind === "explicit_delete") mcpConnectionMetrics.explicitDeletes++;
    if (kind === "admission_exhaustion") mcpConnectionMetrics.admissionExhaustions++;
    if (kind === "sse_writer_stalled") mcpConnectionMetrics.stalledSseWriters++;
    if (kind === "transport_closed") mcpConnectionMetrics.transportClosures++;
  };

  const mcpHttpDeps = {
    config,
    db,
    transports,
    mcpServers,
    mcpSessions,
    logicalContinuity,
    policyWaiters,
    mcpAdmission,
    mcpWaiterAdmission,
    mcpResourceAdmission,
    expiredMcpOperations,
    operationDiagnostics,
    qualificationEvidence,
    goalStore,
    sessionLifecycle,
    workspaceAppResourceMetrics,
    recordUnknownSessionRequest: (sessionId: string) => {
      mcpConnectionMetrics.unknownSessionRequests++;
      recordMcpConnectionEvent({ kind: "unknown_session_404", sessionId, requestKind: "stale_transport" });
    },
    recordFreshInitialization: (reconnected: boolean, durationMs?: number) => {
      mcpConnectionMetrics.freshInitializations++;
      recordMcpConnectionEvent({ kind: "fresh_initialization", requestKind: "initialize", durationMs });
      if (reconnected) {
        mcpConnectionMetrics.reconnects++;
        recordMcpConnectionEvent({ kind: "reconnect_success", requestKind: "initialize", durationMs });
      }
    },
    recordMcpConnectionEvent,
    onWebUiToolSurfaceQualified: () => {
      dispatchOutbox.resumeSuspendedByReason("reviewer.browser_turn.ready", "webui_tool_surface_unavailable");
      void reviewerTurnDispatcher.drainOnce();
    },
    onApprovalAttentionTarget: (workspaceSessionId: string, available: boolean) =>
      approvalAttentionDispatcher?.setTargetAvailable(workspaceSessionId, available),
    onApprovalAttentionTargetIdentity: (
      workspaceSessionId: string,
      target: { reviewerContextId: string; surfaceInstanceId: string; connectionGeneration: string },
      available: boolean,
    ) => {
      approvalAttentionDispatcher?.setTargetIdentity(workspaceSessionId, target, available);
      // K17-005: an authenticated target registration IS the app_connected
      // observation, scoped to the exact principal, reviewer context, surface
      // instance, and connection generation.
      approvalSurfaceEvents?.record(workspaceSessionId, available ? "app_connected" : "attention_event_committed", {
        reviewerContextId: target.reviewerContextId,
        surfaceInstanceId: target.surfaceInstanceId,
        connectionGeneration: target.connectionGeneration,
      });
    },
    onWebUiModernCatalogEvent: (event: WebUiModernCatalogEvent) => {
      webuiToolSurfaceAuthority.recordModernCatalogEvent(event);
    },
    onCatalogDiscoveryDiagnostic: (entry: import("./webui/tool-surface-authority.js").CatalogDiscoveryDiagnostic) => {
      webuiToolSurfaceAuthority.recordDiscoveryDiagnostic(entry);
    },
    trackSocketAbort,
    bearerAuth: () => bearerAuth,
    // K-REV (A3 race fence): live token revalidation at surface registration.
    oauthVerifier: () => oauthProvider
      ? { verifyAccessToken: (token: string) => oauthProvider.verifyAccessToken(token) }
      : undefined,
    resourceServerUrl: () => resourceServerUrl,
    oauthEnabled: () => oauthEnabled,
    shuttingDown: () => shuttingDown,
    serveWorkspaceAppResource,
    onScheduledJobCreated: () => scheduledJobRuntimeRef?.wake(),
    createServerForSession: (
      connectionContext: ConnectionContext,
      onToolCatalogHandshake?: Parameters<typeof createMcpServer>[26],
      onToolCatalogDiscovered?: Parameters<typeof createMcpServer>[35],
      onApprovalAttentionTarget?: Parameters<typeof createMcpServer>[36],
      onApprovalAttentionTargetIdentity?: Parameters<typeof createMcpServer>[40],
    ) => createMcpServer(
      config,
      workspaces,
      reviewCheckpoints,
      processSessions,
      workSessions,
      agentRegistry,
      eventStore,
      continuationManager,
      dispatchOutbox,
      policyEngine,
      policyEnforcer,
      approvalRequests,
      missionLedger,
      connectionContext,
      reviewWorkflow,
      liveWaiters,
      agentMessages,
      supervisorRuns,
      supervisorWake,
      () => scheduledJobRuntimeRef?.wake(),
      db,
      mutationReceipts,
      (uri) => {
        if (uri === WORKSPACE_APP_URI) workspaceAppResourceMetrics.currentHashed++;
        else if (uri === OPENAI_WORKSPACE_APP_URI) workspaceAppResourceMetrics.openAiCompatibility++;
        else if (uri === LEGACY_WORKSPACE_APP_URI) workspaceAppResourceMetrics.legacyKontrol++;
        else if (uri === DEVDESKTOP_WORKSPACE_APP_URI) workspaceAppResourceMetrics.devDesktopMigration++;
      },
      recordPhaseTiming,
      scheduledJobs,
      reviewRoutes,
      onToolCatalogHandshake ?? ((uri) => { /* noop handshake */ }),
      (jobId) => reconcileScheduledJob?.(jobId) ?? Promise.resolve(undefined),
      qualificationEvidence,
      reviewBrowserController,
      reviewThreads,
      reviewBrowserJobs,
      goalStore,
      webuiProjectService,
      webuiReviewBootstrap,
      onToolCatalogDiscovered,
      onApprovalAttentionTarget,
      runtimeQualificationAuthority,
      approvalAttentionDispatcher,
      approvalSurfaceEvents,
      onApprovalAttentionTargetIdentity,
      // K-REV (B1): terminate active transports on participant revocation.
      (participantId) => sessionLifecycle.invalidatePrincipalSessions(
        [`participant:${participantId}`],
        "participant_revoked",
      ),
      // K-REV (B1): terminate active transports on external reviewer
      // enrollment revocation.
      (enrollmentId) => sessionLifecycle.invalidateOAuthSessions(
        (state) => state.externalEnrollmentId === enrollmentId,
        "external_enrollment_revoked",
      ),
    ),
    mutationReceipts,
    workspaces,
    reviewCheckpoints,
    processSessions,
    agentPtyBindings,
    workSessions,
    agentRegistry,
    eventStore,
    continuationManager,
    dispatchOutbox,
    policyEngine,
    policyEnforcer,
    approvalRequests,
    missionLedger,
    reviewWorkflow,
    liveWaiters,
    agentMessages,
    supervisorRuns,
    supervisorWake,
    scheduledJobs,
    reviewRoutes,
    reviewThreads,
    reviewBrowserJobs,
    reviewBrowserController,
    webuiProjectService,
    webuiReviewBootstrap,
    reviewerTurnDispatcher,
  };

  // Peer listener (M1): strictly opt-in, separately authenticated, sharing
  // every manager/DB/session map with the owner app. The MCP handler is the
  // same code path with isPeerListener set; req.peerPrincipal (attached by
  // the peer middleware) drives all peer authorization.
  let peerApp: import("express").Express | undefined;
  let peerRegistry: import("./peer/auth.js").PeerCredentialRegistry | undefined;
  if (config.peer) {
    // K-REV (B1): peer credential registry hot-reload must terminate active
    // peer transports without waiting for a new request. The reload bumps
    // the grant generation; any session whose recorded revision is stale is
    // force-terminated. This is proactive closure of an already-superseded
    // authority — the per-request fence at mcp-http:839 stays as the
    // second line.
    peerRegistry = PeerCredentialRegistry.open(config.peer.credentialFile, {
      onReload: (event) => {
        if (!event.changed) return;
        sessionLifecycle.invalidateOAuthSessions((state) => {
          if (state.authSource !== "peer_token") return false;
          // No revision recorded (legacy session): fall back to client-wide
          // so authority loss never fails open.
          return state.peerAuthorizationRevision === undefined
            || state.peerAuthorizationRevision < event.generation;
        }, "peer_authority_registry_reload");
      },
    });
    const peerMcpDeps: McpHttpDeps = { ...mcpHttpDeps, isPeerListener: () => true };
    peerApp = createPeerHttpApp({
      config,
      registry: peerRegistry,
      isShuttingDown: () => shuttingDown,
      workspaces,
      workSessions,
      reviewCheckpoints,
      reviewWorkflow,
      eventStore,
      dispatchOutbox,
      missionLedger,
      database: db,
      handleMcpRequest: (req, res) => {
        void handleMcpHttpRequest(peerMcpDeps, req, res);
      },
    });
  }

  // Public OAuth MCP listener (P0-02): strictly opt-in via config.publicMcp
  // (which loadConfig only produces in authMode=oauth). Shares every
  // manager/DB/session map with the owner app through the deps spread; only
  // the listener-kind fence differs (publicListener → "owner_public"
  // sessions). Auth is derived ONCE above: the same provider, bearer gate,
  // and resource URL as the owner listener — never a second provider.
  let publicApp: Express | undefined;
  if (config.publicMcp) {
    const publicMcpDeps: McpHttpDeps = {
      ...mcpHttpDeps,
      publicListener: () => true,
      bearerAuth: () => publicBearerAuth,
      oauthEnabled: () => true,
    };
    // P0-04 wiring: the trusted-proxy policy derives ONCE at startup from the
    // enabled owner_public profiles TARGETING the public OAuth listener
    // (F3-C: a secure_tunnel_listener profile's relay peers must never become
    // trusted peers here — the helper filters target too; this call-site
    // filter keeps the contract visible where the policy is derived).
    const publicProxyPolicy = trustedProxyPolicyForIngressProfiles(
      config.ingress?.profiles.filter(
        (profile) => profile.audience === "owner_public" && profile.target === "public_oauth_listener",
      ),
    );
    publicApp = createPublicMcpApp({
      config,
      oauthProvider: oauthProvider!,
      resourceServerUrl: resourceServerUrl!,
      bearerAuth: publicBearerAuth!,
      // F2-A: the public app builds its OWN OAuth router with SDK rate
      // limiters disabled — the owner keeps deriveAuth's router and budgets.
      trustedProxyPolicy: publicProxyPolicy,
      // F2-1: operator-tunable edge caps from config.
      edgeOAuthSurfaceMaxPerMinute: config.publicMcp.edgeOAuthSurfaceMaxPerMinute,
      edgeMcpMaxPerMinute: config.publicMcp.edgeMcpMaxPerMinute,
      edgeAuthorizeMaxAttemptsPerWindow: config.publicMcp.edgeAuthorizeMaxAttemptsPerWindow,
      // K-REV endurance: boolean operational readiness for the deployed
      // HTTPS intermediary (the stable-beta soak's deployed-intermediary
      // check). Reuses the owner readiness pipeline's aggregate verdict;
      // the boolean is the ONLY thing this exposes — check detail stays on
      // the owner listener.
      publicReady: async () => {
        try {
          const probeRequest = { headers: {} } as unknown as Request;
          const checks = await readinessChecks(readinessDeps, probeRequest, false);
          return Object.values(checks).every((check) => check.ok);
        } catch {
          return false;
        }
      },
      handleMcpRequest: (req, res) => {
        void handleMcpHttpRequest(publicMcpDeps, req, res);
      },
    }).app;
  }

  const diagnosticsDeps = {
    config,
    mcpSessions,
    mcpAdmission,
    mcpWaiterAdmission,
    mcpResourceAdmission,
    expiredMcpOperations,
    operationDiagnostics,
    qualificationEvidence,
    sessionLifecycle,
    policyWaiters,
    workspaceAppResourceMetrics,
    workspaceStateMapTelemetry: () => workspaces.stateMapTelemetry(),
    eventStoreMemoryTelemetry: () => eventStore.memoryTelemetry(),
    mcpConnectionMetrics,
    logicalContinuity,
    startupRecovery,
    workflowLifecycleRecovery: () => inspectWorkflowLifecycleRecovery(db),
    databaseIntegrity,
    maintenanceStats,
    snapshotStoreDiagnostics,
    degradedAuditSnapshot,
    processSessionMetrics: () => processSessions.getMetrics(),
    scheduledJobMetrics: () => scheduledJobRuntime?.getMetrics() ?? { available: false },
    countActiveWorkSessions: () => workSessions.countActiveWorkSessions(),
    countPendingReviews: () => workSessions.countPendingReviews(),
    countAliveAgents: () => agentRegistry?.listAlive?.()?.length ?? 0,
    listPendingApprovals: () => approvalRequests.listPending(),
    approvalPresentationDiagnostics: () => approvalRequests.presentationDiagnostics(),
    sqlite: () => (db as unknown as { sqlite?: { prepare?: (sql: string) => { get?: () => unknown } } }).sqlite,
  };

  app.get("/diagnostics", (req, res) => {
    void handleDiagnostics(diagnosticsDeps, req, res);
  });

  // Kontrol-native activity surface (Finding 9): the page is static; the
  // data endpoint carries the same loopback + diagnostics-credential gate
  // as /diagnostics and returns only scoped operation metadata (never
  // arguments, commands, credentials, or raw outputs).
  const activityDeps = {
    config,
    mcpSessions,
    operationDiagnostics,
  };
  app.get("/activity", (req, res) => {
    handleActivityPage(activityDeps, req, res);
  });
  app.get("/activity/data", (req, res) => {
    handleActivityData(activityDeps, req, res);
  });

  // Server-owned authenticated WebUI readiness projection (P0 #1)
  app.get("/internal/webui-readyz", createWebUiReadinessHandler({
    config,
    database: db,
    effectiveBuildId,
    workspaceAppBuildId: buildMeta.workspaceAppBuildId,
    currentToolSurfaceVersion,
    currentWebUiSubjectMaterial,
    qualificationReceipts,
    toolSurfaceAuthority: webuiToolSurfaceAuthority,
    webuiProjectService,
    reviewBrowserController,
    providers: webuiProviders,
    agentRegistry,
    isReviewSubsystemHealthy: () => Boolean(reviewWorkflow && workSessions && eventStore),
  }));

  if (config.acpEnabled) {
    app.use("/acp", createAcpServer(
      workspaces,
      workSessions,
      agentRegistry,
      config.acpSharedSecret,
      config.acpAdapterSecret,
      eventStore,
      continuationManager,
      reviewCheckpoints,
      reviewWorkflow,
      policyEnforcer,
      approvalRequests,
      config.acpAgentSecret,
      config.acpReviewerSecret,
      { enabled: config.webhookEnabled, allowedHosts: config.webhookAllowedHosts },
      db,
      scheduledJobs,
    ));
  }
  app.post("/pty-review/renew", (req, res) => {
    handleAgentPtyCredentialRenewal(mcpHttpDeps, req, res);
  });
  // F-020: Out-of-band one-time enrollment credential exchange (never in MCP tool transcripts).
  app.post(
    "/participants/:participantId/exchange-credential",
    express.json({ limit: "8kb" }),
    (req, res) => {
      handleParticipantCredentialExchange({ config, db, eventStore }, req, res);
    },
  );
  app.all("/mcp", (req, res) => {
    void handleMcpHttpRequest(mcpHttpDeps, req, res);
  });

  // Express's JSON parser reports oversize and malformed payloads through the
  // error pipeline. Keep those responses deterministic and protocol-shaped;
  // callers must never receive an HTML error page from a JSON endpoint.
  app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    const parserError = error as { type?: string; status?: number; statusCode?: number };
    if (parserError.type === "entity.too.large" || parserError.status === 413 || parserError.statusCode === 413) {
      if (req.path.startsWith("/mcp")) sendJsonRpcError(res, 413, -32013, "Request body is too large");
      else res.status(413).json({ error: { code: "request_too_large", message: "Request body is too large" } });
      return;
    }
    if (parserError.type === "entity.parse.failed") {
      if (req.path.startsWith("/mcp")) sendJsonRpcError(res, 400, -32700, "Malformed JSON request body");
      else res.status(400).json({ error: { code: "invalid_json", message: "Malformed JSON request body" } });
      return;
    }
    next(error);
  });

  let dispatcher: ContinuationDispatcher | undefined;
  let supervisorRuntime: import("./supervisor-runtime.js").SupervisorRuntime | undefined;
  let replyDispatcher: import("./bridge/reply-dispatcher.js").ReplyDispatcher | undefined;
  let scheduledJobRuntime: import("./scheduling/scheduled-job-runtime.js").ScheduledJobRuntime | undefined;
  let scheduledJobRuntimeRef: import("./scheduling/scheduled-job-runtime.js").ScheduledJobRuntime | undefined;
  let reconcileScheduledJob: ((jobId: string) => Promise<import("./scheduling/scheduled-job-store.js").ScheduledJob | undefined>) | undefined;
  // Single composition-root owner for two-phase admission recovery (P3):
  // runs unconditionally (ACP enabled or disabled) BEFORE any dispatcher starts,
  // and surfaces unresolved cleanup errors via startup diagnostics.
  const admissionRecovery = recoverAbandonedAdmissionReservations({
    db,
    reviewRoutes,
    reviewThreads,
    eventStore,
  });
  if (admissionRecovery.cleanupPending > 0 || admissionRecovery.errors.length > 0) {
    console.error(
      `[kontrol] admission reservation recovery incomplete (resumed=${admissionRecovery.resumed}, compensated=${admissionRecovery.compensated}, cleanupPending=${admissionRecovery.cleanupPending}): ${admissionRecovery.errors.join("; ")}`,
    );
  }
  if (config.acpEnabled) {
    const acp = createAcpRuntime({
      config,
      bridge: { workspaces, workSessions, reviewCheckpoints, agentRegistry, eventStore, continuationManager, dispatchOutbox, missionLedger, supervisorRuns, agentMessages, liveWaiters, scheduledJobs, reviewRoutes, reviewThreads, reviewBrowserJobs, reviewBrowserController, onScheduledJobCreated: () => scheduledJobRuntimeRef?.wake() },
      reviewWorkflow,
      recordPhaseTiming,
      database: db,
    });
    dispatcher = acp.dispatcher;
    supervisorRuntime = acp.supervisorRuntime;
    replyDispatcher = acp.replyDispatcher;
    scheduledJobRuntime = acp.scheduledJobRuntime;
    scheduledJobRuntimeRef = acp.scheduledJobRuntime;
    reconcileScheduledJob = acp.reconcileScheduledJob;
  }

  const shutdown = createShutdownController({
    config,
    db,
    transports,
    mcpServers,
    mcpSessions,
    sessionLifecycle,
    mcpAdmission,
    mcpWaiterAdmission,
    mcpResourceAdmission,
    startupReconciliation,
    maintenance,
    reviewCheckpoints,
    dispatcher,
    supervisorRuntime,
    replyDispatcher,
    scheduledJobRuntime,
    supervisorRuns,
    mcpSessionChurnTimer,
    shuttingDown: { get value() { return shuttingDown; }, set value(v: boolean) { shuttingDown = v; } },
    oauthProvider,
    workspaceStore,
    workSessions,
    agentRegistry,
    eventStore,
    continuationManager,
    dispatchOutbox,
    processSessions,
    shutdownMissionVerifiers,
    integrity,
    reviewBrowserController,
    reviewerTurnDispatcher,
    approvalAttentionDispatcher,
  });
  return {
    app,
    peerApp,
    publicApp,
    config,
    dispatcher,
    qualificationReceipts,
    runtimeQualificationAuthority,
    /**
     * K-REV-014: the canonical OAuth authority for this instance. Test
     * fixtures invoke revokeClient here — the same authority production
     * admin paths use — instead of substituting token revocation.
     */
    oauthProvider,
    close: async () => {
      // K-REV-013: the authority-change subscription belongs to THIS server
      // instance and is disposed by its own close lifecycle — never by a
      // global reset.
      unsubscribeOAuthInvalidation();
      peerRegistry?.close();
      const peerJobRoutesHandle = (peerApp?.locals as { peerJobRoutesHandle?: { close?: () => Promise<void> } } | undefined)?.peerJobRoutesHandle;
      await peerJobRoutesHandle?.close?.();
      await reviewerInvocationDispatcher.stop();
      await shutdown.close();
    },
    drain: shutdown.drain,
  };
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;

  const modulePath = await realpath(fileURLToPath(import.meta.url));
  const entrypointPath = await realpath(process.argv[1]);
  return modulePath === entrypointPath;
}

export async function runServer(config = loadConfig()): Promise<void> {
  // P0.3: deployment/runtime authority is resolved ONCE here, at the process
  // entrypoint, and passed explicitly downstream. Implementation code no
  // longer reads these fields from process.env.
  const deploymentContext = resolveDeploymentContext();
  const moduleBuildMeta = readBuildIdentity(join(dirname(fileURLToPath(import.meta.url)), "build-meta.json"));
  const artifactBuildMeta = deploymentContext.artifactPath
    ? readBuildIdentity(join(deploymentContext.artifactPath, "build-meta.json"))
    : {};
  const buildMeta = moduleBuildMeta.buildId ? moduleBuildMeta : artifactBuildMeta;
  const inheritedLockToken = process.env.KONTROL_RUNTIME_LOCK_TOKEN;
  const runtimeLock: RuntimeLockHandle = inheritedLockToken
    ? { path: runtimeLockPath(config.stateDir), record: assertRuntimeLock(config.stateDir, inheritedLockToken) }
    : await acquireRuntimeLock(config.stateDir, {
      launcher: deploymentContext.launcher ?? "serve",
      generationId: deploymentContext.launchGenerationId,
      buildId: buildMeta.buildId,
      artifactPath: dirname(fileURLToPath(import.meta.url)),
      port: config.port,
    });
  const ownsRuntimeLock = !inheritedLockToken;
  let serverResources: ReturnType<typeof createServer>;
  try {
    serverResources = createServer(config, deploymentContext);
  } catch (error) {
    if (ownsRuntimeLock) await releaseRuntimeLock(runtimeLock);
    throw error;
  }
  const { app, peerApp, publicApp, close, drain } = serverResources;
  const runtimeIdentity = createRuntimeIdentityRecord(
    buildMeta,
    process.argv.join(" "),
    {
      artifactPath: dirname(fileURLToPath(import.meta.url)),
      generationId: runtimeLock.record.generationId,
    },
  );
  let runtimeIdentityWritten = false;
  const httpServer = app.listen(config.port, config.host, () => {
    // P2 / P1 #51: Log build info at startup for dirty-deployment visibility.
    // Prefer the embedded build meta (artifact identity); fall back to git working tree.
    let commit = "unknown";
    let dirty = false;
    let dirtyFileCount = 0;
    try {
      const metaPath = join(dirname(fileURLToPath(import.meta.url)), "build-meta.json");
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      commit = meta.gitSha ?? "unknown";
      dirty = (meta.gitDirty ?? 0) > 0;
      dirtyFileCount = meta.gitDirty ?? 0;
      console.log(`[build] id=${meta.buildId ?? "dev"} version=${meta.version} sha=${commit} dirty=${dirtyFileCount} schema=${meta.schemaHash} built=${meta.buildTimestamp}`);
    } catch {
      try {
        commit = execSync("git rev-parse HEAD 2>/dev/null || echo unknown", { encoding: "utf8" }).trim();
        const status = execSync("git status --porcelain 2>/dev/null", { encoding: "utf8" }).trim();
        if (status) {
          dirty = true;
          dirtyFileCount = status.split("\n").length;
        }
      } catch { /* ignore */ }
    }

    console.log(
      `kontrol listening on http://${config.host}:${config.port}/mcp`,
    );
    console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log(
      config.authMode === "tunnel"
        ? "auth: tunnel mode (loopback only; OAuth disabled on /mcp; ChatGPT connects with No Authentication)"
        : "auth: oauth owner-token flow required",
    );
    console.log(`logging: ${config.logging.level} ${config.logging.format}`);
    console.log(`request logging: ${config.logging.requests ? "enabled" : "disabled"}`);
    console.log(`asset logging: ${config.logging.assets ? "enabled" : "disabled"}`);
    console.log(`trust proxy: ${config.logging.trustProxy ?? "disabled"}`);
    // P2: Build info for dirty-deployment visibility
    console.log(`build commit: ${commit.slice(0, 8)} dirty: ${dirty ? `YES (${dirtyFileCount} files)` : "no"} built: ${new Date().toISOString()}`);
  });
  await new Promise<void>((resolve, reject) => {
    const onListening = () => {
      httpServer.off("error", onError);
      resolve();
    };
    const onError = (error: Error) => {
      httpServer.off("listening", onListening);
      reject(error);
    };
    httpServer.once("listening", onListening);
    httpServer.once("error", onError);
  }).catch(async (error) => {
    // Express leaves the HTTP server object allocated when the bind emits an
    // error. Close that object before tearing down the application resources;
    // otherwise a failed competing launch can retain a listener/timer long
    // enough to look like a hung process and obscure the real EADDRINUSE.
    try {
      if (httpServer.listening) {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      } else {
        httpServer.closeAllConnections?.();
      }
    } catch {
      // The socket never became ours or was already closed; resource cleanup
      // below remains authoritative.
    }
    await close();
    if (ownsRuntimeLock) await releaseRuntimeLock(runtimeLock);
    throw new Error(`kontrol failed to listen on ${config.host}:${config.port}: ${error instanceof Error ? error.message : String(error)}`);
  });
  let peerHttpServer: import("node:http").Server | undefined;
  let closePeerHttpServer: (() => Promise<void>) | undefined;
  if (peerApp && config.peer) {
    peerHttpServer = peerApp.listen(config.peer.port, config.peer.bindHost);
    try {
      await new Promise<void>((resolve, reject) => {
        const onListening = () => {
          peerHttpServer!.off("error", onError);
          resolve();
        };
        const onError = (error: Error) => {
          peerHttpServer!.off("listening", onListening);
          reject(error);
        };
        peerHttpServer!.once("listening", onListening);
        peerHttpServer!.once("error", onError);
      });
      console.log(`peer listener: http://${config.peer.bindHost}:${config.peer.port}/mcp (authenticated peers only)`);
    } catch (error) {
      // Candidate launch rollback: close both listener objects and the
      // shared app resources; never publish a healthy generation with only
      // one of the configured listeners alive.
      try {
        if (peerHttpServer.listening) {
          await new Promise<void>((resolve) => peerHttpServer!.close(() => resolve()));
        } else {
          peerHttpServer.closeAllConnections?.();
        }
      } catch {
        // Socket never became ours; resource cleanup below remains authoritative.
      }
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      // Stop the peer job reaper and close the job store before the shared
      // close() — a job-route teardown failure must never mask the original
      // bind failure.
      try {
        const peerJobRoutesHandle = (peerApp?.locals as { peerJobRoutesHandle?: { close?: () => Promise<void> } } | undefined)?.peerJobRoutesHandle;
        await peerJobRoutesHandle?.close?.();
      } catch {
        // Resource cleanup below remains authoritative.
      }
      await close();
      if (ownsRuntimeLock) await releaseRuntimeLock(runtimeLock);
      throw new Error(`kontrol peer listener failed to bind ${config.peer.bindHost}:${config.peer.port}: ${error instanceof Error ? error.message : String(error)}`);
    }
    closePeerHttpServer = async () => {
      if (peerHttpServer!.listening) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          const deadline = setTimeout(() => {
            (peerHttpServer as { closeAllConnections?: () => void }).closeAllConnections?.();
            finish();
          }, 5_000);
          peerHttpServer!.close(() => {
            clearTimeout(deadline);
            finish();
          });
        });
      }
      // The listener no longer accepts requests. Drain the durable peer-result
      // consumer before its sidecar and shared outbox/database are closed.
      try {
        const peerJobRoutesHandle = (peerApp?.locals as { peerJobRoutesHandle?: { close?: () => Promise<void> } } | undefined)?.peerJobRoutesHandle;
        await peerJobRoutesHandle?.close?.();
      } catch {
        // Socket shutdown remains authoritative; shared shutdown reports its own drain failures.
      }
    };
  }
  let publicHttpServer: import("node:http").Server | undefined;
  let closePublicHttpServer: (() => Promise<void>) | undefined;
  if (publicApp && config.publicMcp) {
    publicHttpServer = publicApp.listen(config.publicMcp.port, config.publicMcp.bindHost);
    try {
      await new Promise<void>((resolve, reject) => {
        const onListening = () => {
          publicHttpServer!.off("error", onError);
          resolve();
        };
        const onError = (error: Error) => {
          publicHttpServer!.off("listening", onListening);
          reject(error);
        };
        publicHttpServer!.once("listening", onListening);
        publicHttpServer!.once("error", onError);
      });
      console.log(`public MCP listener: http://${config.publicMcp.bindHost}:${config.publicMcp.port}/mcp (OAuth required)`);
    } catch (error) {
      // Candidate launch rollback (mirrors the peer bind block): close the
      // failing listener object, every already-bound listener, and the shared
      // app resources; never publish a half-bound generation.
      try {
        if (publicHttpServer.listening) {
          await new Promise<void>((resolve) => publicHttpServer!.close(() => resolve()));
        } else {
          publicHttpServer.closeAllConnections?.();
        }
      } catch {
        // Socket never became ours; resource cleanup below remains authoritative.
      }
      await closePeerHttpServer?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await close();
      if (ownsRuntimeLock) await releaseRuntimeLock(runtimeLock);
      throw new Error(`kontrol public MCP listener failed to bind ${config.publicMcp.bindHost}:${config.publicMcp.port}: ${error instanceof Error ? error.message : String(error)}`);
    }
    closePublicHttpServer = () => new Promise<void>((resolve) => {
      if (!publicHttpServer!.listening) {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const deadline = setTimeout(() => {
        (publicHttpServer as { closeAllConnections?: () => void }).closeAllConnections?.();
        finish();
      }, 5_000);
      publicHttpServer!.close(() => {
        clearTimeout(deadline);
        finish();
      });
    });
  }

  try {
    writeRuntimeIdentity(config.stateDir, runtimeIdentity);
    runtimeIdentityWritten = true;
  } catch (error) {
    await closePeerHttpServer?.();
    await closePublicHttpServer?.();
    await close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    if (ownsRuntimeLock) await releaseRuntimeLock(runtimeLock);
    throw new Error(`kontrol could not publish runtime identity: ${error instanceof Error ? error.message : String(error)}`);
  }

  let shutdownStarted = false;
  const shutdown = async () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    try {
      await drain();
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const deadline = setTimeout(() => {
          httpServer.closeAllConnections?.();
          finish();
        }, 5_000);
        httpServer.close(() => {
          clearTimeout(deadline);
          finish();
        });
      });
      await closePeerHttpServer?.();
      await closePublicHttpServer?.();
      await close();
      if (runtimeIdentityWritten) removeRuntimeIdentity(config.stateDir, runtimeIdentity.instanceId);
      if (ownsRuntimeLock) await releaseRuntimeLock(runtimeLock);
      process.exit(0);
    } catch (error) {
      console.error(`kontrol graceful shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof McpDrainIncompleteError) {
        // Leave the generation, transports, and SQLite alive while the
        // authoritative handlers still own admission. A later signal can
        // retry the drain after they settle; emergency process termination
        // remains the supervisor's bounded stop policy.
        shutdownStarted = false;
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
        return;
      }
      await close();
      if (runtimeIdentityWritten) removeRuntimeIdentity(config.stateDir, runtimeIdentity.instanceId);
      if (ownsRuntimeLock) await releaseRuntimeLock(runtimeLock);
      process.exit(1);
    }
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (await isMainModule()) {
  await runServer().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
