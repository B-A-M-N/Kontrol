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
import { loadConfig, type ServerConfig, type WidgetMode } from "./config.js";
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
import { createStartupReconciliation } from "./server/startup-recovery.js";
import { createShutdownController, McpDrainIncompleteError } from "./server/shutdown.js";
import { createAcpRuntime } from "./server/acp-runtime.js";
import { RuntimeQualificationReceiptStore } from "./qualification/runtime-receipts.js";
import {
  deriveApprovalSubjectFingerprint,
  deriveWebUiSubjectFingerprint,
  readCurrentWebUiSubjectMaterial,
} from "./qualification/runtime-qualification.js";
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
import { createAcpServer } from "./acp-server.js";
import { type ContinuationDispatcher, type LiveWaiterRegistry } from "./acp-bridge.js";
import { createEventStore } from "./event-log.js";
import { createContinuationManager } from "./continuation.js";
import { createDispatchOutbox } from "./dispatch-outbox.js";
import { createScheduledJobStore } from "./scheduling/scheduled-job-store.js";
import { createReviewRouteStore } from "./review-handoff/route-store.js";
import { createReviewThreadStore } from "./review-thread/thread-store.js";
import { createReviewerJobStore } from "./review-thread/reviewer-job-store.js";
import { createReviewerBrowserController, createWebUiProjectBrowserAdapter } from "./review-browser/browser-controller.js";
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
import { createMissionLedger } from "./mission-ledger.js";
import { createAgentMessageManager } from "./agent-messages.js";
import { createMutationReceiptStore, type MutationReceiptStore } from "./mutation-receipts.js";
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
import { createHttpApp, mountWorkspaceAppAssets } from "./server/app.js";
import { createPeerHttpApp } from "./server/peer-app.js";
import { createPublicMcpApp } from "./server/public-mcp-app.js";
import { trustedProxyPolicyForIngressProfiles } from "./ingress/proxy-context.js";
import { PeerCredentialRegistry } from "./peer/auth.js";
import { restorePeerWorktreeOwners } from "./peer/workspace-guard.js";
import { createWorkspaceAppResourceServer } from "./server/workspace-resource-route.js";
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

  const buildMeta = readBuildIdentity(join(dirname(fileURLToPath(import.meta.url)), "build-meta.json"));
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
  );
  const mcpWaiterAdmission = new McpAdmission(
    config.mcpMaxWaiters,
    config.mcpMaxWaitersPerSession,
    config.mcpMaxWaiterQueue,
    config.mcpMaxQueuePerSession,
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
  const { oauthEnabled, oauthProvider, bearerAuth, resourceServerUrl, oauthRouter } = deriveAuth(config);
  const { app } = createHttpApp({ config, oauthProvider, resourceServerUrl, bearerAuth, oauthRouter });
  // ONE shared DB handle for every manager + the review workflow service, so the
  // workflow can commit state + event log in a SINGLE transaction (P1 #15).
  // P0.3: deployment identity flows from the entrypoint-resolved context via
  // config — the DB layer never reads process.env.
  const db: DatabaseHandle = openDatabase(config.stateDir, {
    deploymentId: deploymentContext.deploymentId,
    expectedSchemaVersion: deploymentContext.expectedSchemaVersion,
    expectedBuildId: deploymentContext.expectedBuildId ?? (buildMeta.buildId ? brandBuildId(buildMeta.buildId) : undefined),
    stateAccess: config.stateAccess,
  });
  const goalStore = createGoalStore(db);
  if (config.peer) restorePeerWorktreeOwners(config.stateDir);
  const qualificationEvidence = new McpQualificationEvidenceJournal(db.sqlite);
  const mutationReceipts = createMutationReceiptStore(db);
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

  const qualificationReceipts = new RuntimeQualificationReceiptStore(db.db);
  const effectiveBuildId = buildMeta.buildId ?? config.expectedBuildId;
  const currentToolSurfaceVersion = () => readMcpToolSurface().version;
  const currentWebUiSubjectMaterial = () => readCurrentWebUiSubjectMaterial(db.sqlite, {
    buildId: effectiveBuildId ?? "unknown",
    toolSurfaceVersion: currentToolSurfaceVersion(),
    configuredProfileId: config.webuiBrowserProfileId,
  });
  const currentWebUiSubjectFingerprint = () => {
    if (!effectiveBuildId) return undefined;
    return deriveWebUiSubjectFingerprint(currentWebUiSubjectMaterial());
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
        toolSurfaceAssurance: checkWebUiToolSurfaceAssurance(),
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
  // Seed the well-known topology: the WebUI is the ACP reviewer;
  // the CLI coding agent registers itself as the ACP *agent* at runtime.
  agentRegistry.ensure({
    name: "webui",
    url: "ui://kontrol/workspace-app.html",
    description: "Kontrol review WebUI — the reviewer surface that may explicitly submit bounded work to a coding agent and signs off (Nelson Wiggum Loop).",
    role: "reviewer",
    tags: ["webui", "reviewer"],
    ttlSeconds: 60 * 60 * 24 * 365,
  });
  const eventStore = createEventStore(db, recordPhaseTiming);
  const continuationManager = createContinuationManager(db);
  const dispatchOutbox = createDispatchOutbox(db);
  const scheduledJobs = createScheduledJobStore(db, dispatchOutbox);
  const reviewBrowserController = createReviewerBrowserController({
    database: db,
    stateDir: config.stateDir,
    dispatchOutbox,
    chromePath: config.reviewBrowserChromePath,
    attachUserDataDir: config.reviewBrowserAttachUserDataDir,
  });
  const reviewRoutes = createReviewRouteStore(db, {
    onEvent: (type, sessionId, payload) => {
      const event = eventStore.appendEvent({ type, sessionId, payload }, { publish: false });
      eventStore.publishEvents([event]);
    },
    installationId,
    providers: reviewBrowserController.providers,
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
  });
  const webuiReviewBootstrap = createWebUiReviewBootstrap({
    database: db,
    webuiProjectService,
    reviewRoutes,
    reviewThreads,
    reviewBrowserController,
  });
  const WEBUI_CATALOG_DISCOVERY_MAX_AGE_MS = 15 * 60_000;
  let authoritativeWebUiCatalog: { version: string; sha256: string; toolCount: number } | undefined;
  let recentModernWebUiCatalog: {
    discovered?: {
      status: "discovered_current";
      serverVersion: string;
      serverCatalogSha256: string;
      toolCount: number;
      requiredProtocolToolsPresent: boolean;
      observedAt: string;
      observedAtMs: number;
    };
    handshakeStatus?: "accepted" | "rejected";
    handshakeVersion?: string;
    handshakeObservedAtMs?: number;
  } = {};

  const recordWebUiCatalogReference = (version: string, sha256: string, toolCount: number) => {
    if (!authoritativeWebUiCatalog || authoritativeWebUiCatalog.version !== version) {
      authoritativeWebUiCatalog = { version, sha256, toolCount };
    }
  };

  const hasCurrentWebUiRoundTripReceipt = (currentVersion: string): boolean => {
    const webuiSubjectFp = currentWebUiSubjectFingerprint();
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
  };

  const inspectWebUiToolSurfaceStatus = (): {
    assurance: "qualified" | "discovered_current" | "incompatible" | "unknown";
    explicitCatalogAccepted: boolean;
    discoveredCurrent: boolean;
    qualifiedByReceipt: boolean;
  } => {
    const now = Date.now();
    const currentVersion = readMcpServerVersion();
    const expectedSha = authoritativeWebUiCatalog?.version === currentVersion
      ? authoritativeWebUiCatalog.sha256
      : undefined;

    const webuiSessions = [...mcpSessions.values()].filter(
      (s) => !s.closed && s.authSource === "webui_reviewer_token" && s.authenticatedPrincipalId === "webui-reviewer",
    );
    const currentSessions = webuiSessions.filter((s) => !s.toolSurfaceVersion || s.toolSurfaceVersion === currentVersion);
    const handshakes = currentSessions
      .map((s) => s.toolCatalogHandshake)
      .filter((h): h is NonNullable<typeof h> => Boolean(h));

    const modernHandshakeFresh = Boolean(
      recentModernWebUiCatalog.handshakeStatus
      && recentModernWebUiCatalog.handshakeVersion === currentVersion
      && recentModernWebUiCatalog.handshakeObservedAtMs !== undefined
      && (now - recentModernWebUiCatalog.handshakeObservedAtMs) <= WEBUI_CATALOG_DISCOVERY_MAX_AGE_MS,
    );

    // 1. Explicit catalog-ack mismatch ALWAYS remains incompatible.
    if (
      handshakes.some((h) => h.status === "rejected")
      || (modernHandshakeFresh && recentModernWebUiCatalog.handshakeStatus === "rejected")
    ) {
      return { assurance: "incompatible", explicitCatalogAccepted: false, discoveredCurrent: false, qualifiedByReceipt: false };
    }

    // 2. Check for explicit catalog fingerprint or required-tool mismatch on discovered WebUI sessions.
    const statefulDiscoveries = currentSessions
      .filter((s) => Boolean(s.toolCatalogDiscovery))
      .map((s) => ({
        discovery: s.toolCatalogDiscovery!,
        recentAtMs: Math.max(s.toolCatalogDiscovery!.observedAtMs, s.lastTransportActivityAt),
      }))
      .filter((entry) => (now - entry.recentAtMs) <= WEBUI_CATALOG_DISCOVERY_MAX_AGE_MS);

    const modernDiscovery = recentModernWebUiCatalog.discovered
      && (now - recentModernWebUiCatalog.discovered.observedAtMs) <= WEBUI_CATALOG_DISCOVERY_MAX_AGE_MS
      ? recentModernWebUiCatalog.discovered
      : undefined;

    const allRecentDiscoveries = [
      ...statefulDiscoveries.map((e) => e.discovery),
      ...(modernDiscovery ? [modernDiscovery] : []),
    ];

    if (
      allRecentDiscoveries.some(
        (d) =>
          d.serverVersion !== currentVersion
          || !d.requiredProtocolToolsPresent
          || (expectedSha !== undefined && d.serverCatalogSha256 !== expectedSha),
      )
    ) {
      return { assurance: "incompatible", explicitCatalogAccepted: false, discoveredCurrent: false, qualifiedByReceipt: false };
    }

    // 3. Optional higher-assurance Kontrol catalog-ack extension accepted -> qualified.
    if (
      handshakes.some((h) => h.status === "accepted")
      || (modernHandshakeFresh && recentModernWebUiCatalog.handshakeStatus === "accepted")
    ) {
      return { assurance: "qualified", explicitCatalogAccepted: true, discoveredCurrent: true, qualifiedByReceipt: false };
    }

    // 4. Standards-compatible WebUI catalog discovery: recent authenticated
    //    webui_reviewer_token session completed tools/list for exact current
    //    toolSurfaceVersion + catalog fingerprint. Recorded as `discovered_current`
    //    (NEVER `accepted`); upgraded to `qualified` only by a current real
    //    `webui_round_trip` receipt.
    const hasCurrentDiscovery = allRecentDiscoveries.some(
      (d) =>
        d.status === "discovered_current"
        && d.serverVersion === currentVersion
        && d.requiredProtocolToolsPresent
        && (expectedSha === undefined || d.serverCatalogSha256 === expectedSha),
    );
    if (hasCurrentDiscovery) {
      const receiptQualified = hasCurrentWebUiRoundTripReceipt(currentVersion);
      return {
        assurance: receiptQualified ? "qualified" : "discovered_current",
        explicitCatalogAccepted: false,
        discoveredCurrent: true,
        qualifiedByReceipt: receiptQualified,
      };
    }

    return { assurance: "unknown", explicitCatalogAccepted: false, discoveredCurrent: false, qualifiedByReceipt: false };
  };

  const checkWebUiToolSurfaceAssurance = (): "qualified" | "discovered_current" | "incompatible" | "unknown" =>
    inspectWebUiToolSurfaceStatus().assurance;
  const reviewerTurnDispatcher = createReviewerTurnDispatcher({
    outbox: dispatchOutbox,
    jobs: reviewBrowserJobs,
    browser: reviewBrowserController,
    checkToolSurfaceAssurance: checkWebUiToolSurfaceAssurance,
    requireQualifiedToolSurface: config.deploymentProfile === "webui_supervised",
  });
  reviewerTurnDispatcher.start();
  const supervisorRuns = createSupervisorRuns(db);
  const approvalRequests = createApprovalRequestManager(db, {
    directReattachGraceMs: config.policyDirectApprovalReattachGraceMs,
    directToolApprovalTtlMs: config.policyDirectApprovalTtlMs,
  });
  approvalRequestsForAttention = approvalRequests;
  approvalAttentionDispatcher = createApprovalAttentionDispatcher({ outbox: dispatchOutbox, approvals: approvalRequests, events: eventStore });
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
    eventStore,
    mutationReceipts,
    reviewCheckpoints,
    managedWorktreeGc: () => workspaces.collectRetiredManagedWorktrees(
      (workspaceId) => processSessions.countRunningForWorkspace(workspaceId),
    ),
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
    reviewRoutes,
    reviewBrowserJobs,
    onBrowserTargetsSettled: async (targets) => {
      for (const target of targets) {
        await reviewBrowserController.closeFreshTurnTarget(target.profileId, target.targetId).catch(() => undefined);
      }
    },
    interruptWorkSessionForCorrection: (workSessionId) => processSessions.interruptWorkSessionForCorrection(workSessionId),
  });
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
    onWebUiModernCatalogEvent: (event: {
      kind: "discovered_current" | "handshake_accepted" | "handshake_rejected";
      serverVersion: string;
      serverCatalogSha256?: string;
      toolCount?: number;
      requiredProtocolToolsPresent?: boolean;
      observedAt: string;
      observedAtMs: number;
    }) => {
      if (event.kind === "discovered_current" && event.serverCatalogSha256 && event.toolCount !== undefined) {
        if (event.requiredProtocolToolsPresent) {
          recordWebUiCatalogReference(event.serverVersion, event.serverCatalogSha256, event.toolCount);
        }
        recentModernWebUiCatalog.discovered = {
          status: "discovered_current",
          serverVersion: event.serverVersion,
          serverCatalogSha256: event.serverCatalogSha256,
          toolCount: event.toolCount,
          requiredProtocolToolsPresent: Boolean(event.requiredProtocolToolsPresent),
          observedAt: event.observedAt,
          observedAtMs: event.observedAtMs,
        };
        if (event.requiredProtocolToolsPresent) {
          dispatchOutbox.resumeSuspendedByReason("reviewer.browser_turn.ready", "webui_tool_surface_unavailable");
          void reviewerTurnDispatcher.drainOnce();
        }
      } else if (event.kind === "handshake_accepted" || event.kind === "handshake_rejected") {
        recentModernWebUiCatalog.handshakeStatus = event.kind === "handshake_accepted" ? "accepted" : "rejected";
        recentModernWebUiCatalog.handshakeVersion = event.serverVersion;
        recentModernWebUiCatalog.handshakeObservedAtMs = event.observedAtMs;
        if (event.kind === "handshake_accepted") {
          dispatchOutbox.resumeSuspendedByReason("reviewer.browser_turn.ready", "webui_tool_surface_unavailable");
          void reviewerTurnDispatcher.drainOnce();
        }
      }
    },
    trackSocketAbort,
    bearerAuth: () => bearerAuth,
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
  if (config.peer) {
    const peerRegistry = PeerCredentialRegistry.open(config.peer.credentialFile);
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
  let publicApp: import("express").Express | undefined;
  if (config.publicMcp) {
    const publicMcpDeps: McpHttpDeps = { ...mcpHttpDeps, publicListener: () => true };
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
      bearerAuth: bearerAuth!,
      // F2-A: the public app builds its OWN OAuth router with SDK rate
      // limiters disabled — the owner keeps deriveAuth's router and budgets.
      trustedProxyPolicy: publicProxyPolicy,
      // F2-1: operator-tunable edge caps from config.
      edgeOAuthSurfaceMaxPerMinute: config.publicMcp.edgeOAuthSurfaceMaxPerMinute,
      edgeMcpMaxPerMinute: config.publicMcp.edgeMcpMaxPerMinute,
      edgeAuthorizeMaxAttemptsPerWindow: config.publicMcp.edgeAuthorizeMaxAttemptsPerWindow,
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
  app.get("/internal/webui-readyz", async (req, res) => {
    const ip = requestIp(req, config.logging.trustProxy) || "";
    const isLoopback = !ip || ip.startsWith("127.") || ip.startsWith("::1") || ip === "::ffff:127.0.0.1";
    if (!isLoopback) {
      return res.status(403).json({ ok: false, error: "Forbidden: loopback-only" });
    }

    const webuiToken = req.header("x-kontrol-webui-reviewer-token")?.trim();
    const authHeader = req.header("authorization")?.trim();
    const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
    const diagHeader = req.header("x-kontrol-diagnostics")?.trim();

    const isWebuiAuth = Boolean(config.webuiReviewerSecret && webuiToken && constantTimeStringEqual(webuiToken, config.webuiReviewerSecret));
    const isOwnerAuth = Boolean(config.oauth.ownerToken && bearerToken && constantTimeStringEqual(bearerToken, config.oauth.ownerToken));
    const isDiagAuth = Boolean(config.diagnosticsSecret && diagHeader && constantTimeStringEqual(diagHeader, config.diagnosticsSecret));

    if (!isWebuiAuth && !isOwnerAuth && !isDiagAuth) {
      return res.status(403).json({
        ok: false,
        error: "Forbidden: valid WebUI reviewer, owner, or diagnostics credential required",
      });
    }

    const resolved = webuiProjectService.resolveBrowserProfile(undefined, { requireAuthenticated: false });
    const toolSurfaceStatus = inspectWebUiToolSurfaceStatus();
    const toolSurfaceAssurance = toolSurfaceStatus.assurance;
    const activeBindings = webuiProjectService.listActiveBindings();
    const hasUncertainBindings = activeBindings.some((b) => b.status === "uncertain" || b.status === "verification_pending");
    const hasAmbiguousProfile = !resolved.ok && resolved.code === "webui_profile_ambiguous";
    const aliveAgents = agentRegistry ? agentRegistry.listAlive() : [];
    const atLeastOneDispatchableWorker = aliveAgents.some((a) => a.role === "agent" && a.alive);

    const signals = {
      browserControllerAvailable: Boolean(reviewBrowserController),
      configuredProfileExists: resolved.ok,
      profileAuthenticated: resolved.ok && resolved.authState === "authenticated",
      projectAdapterAvailable: webuiProjectService.hasBrowserAdapter,
      webuiReviewerTokenAccepted: Boolean(config.webuiReviewerSecret && config.webuiReviewerSecret.length >= 32),
      toolCatalogDiscovered: toolSurfaceAssurance === "discovered_current" || toolSurfaceAssurance === "qualified",
      // Honest separation: true ONLY when the optional Kontrol catalog-ack extension was explicitly accepted.
      // Never inferred from standards-compatible tools/list discovery (`discovered_current`).
      toolCatalogAccepted: toolSurfaceStatus.explicitCatalogAccepted,
      atLeastOneDispatchableWorker,
      reviewSubsystemHealthy: Boolean(reviewWorkflow && workSessions && eventStore),
      noUnresolvedProjectBindingAmbiguity: !hasAmbiguousProfile && !hasUncertainBindings,
    };

    const failures: string[] = [];
    if (!signals.browserControllerAvailable) failures.push("Browser controller is unavailable (reviewBrowserController uninitialized)");
    if (!signals.configuredProfileExists) failures.push("Configured WebUI browser profile does not exist");
    if (!signals.profileAuthenticated) failures.push("Configured WebUI browser profile is not authenticated");
    if (!signals.projectAdapterAvailable) failures.push("ChatGPT project driver adapter is unavailable");
    if (!signals.webuiReviewerTokenAccepted) failures.push("WebUI reviewer secret is not configured or shorter than 32 characters");
    if (!signals.toolCatalogDiscovered) {
      failures.push(
        toolSurfaceAssurance === "incompatible"
          ? "WebUI tool catalog handshake is incompatible (assurance: incompatible)"
          : `WebUI tool catalog has not been discovered by a recent authenticated webui_reviewer_token session (assurance: ${toolSurfaceAssurance})`,
      );
    }
    if (!signals.atLeastOneDispatchableWorker) failures.push("No alive worker agent registered with role='agent'");
    if (!signals.reviewSubsystemHealthy) failures.push("Review subsystem is not healthy");
    if (!signals.noUnresolvedProjectBindingAmbiguity) failures.push("Unresolved WebUI Project binding ambiguity detected");

    const ready = failures.length === 0;
    const webuiSubject = currentWebUiSubjectMaterial();
    const webuiSubjectFp = effectiveBuildId ? deriveWebUiSubjectFingerprint(webuiSubject) : undefined;
    const qualifiedByReceipt = Boolean(
      effectiveBuildId
      && webuiSubjectFp
      && qualificationReceipts.current({
        kind: "webui_round_trip",
        buildId: effectiveBuildId,
        subjectFingerprint: webuiSubjectFp,
        toolSurfaceVersion: currentToolSurfaceVersion(),
      }),
    );
    res.setHeader("Cache-Control", "no-store");
    res.status(ready ? 200 : 503).json({
      ok: ready,
      ready,
      qualified: qualifiedByReceipt,
      buildId: effectiveBuildId,
      workspaceAppBuildId: buildMeta.workspaceAppBuildId,
      toolSurfaceVersion: currentToolSurfaceVersion(),
      toolSurfaceAssurance,
      webuiSubjectFingerprint: webuiSubjectFp,
      webuiSubject,
      signals,
      failures,
    });
  });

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
  if (config.acpEnabled) {
    const acp = createAcpRuntime({
      config,
      bridge: { workspaces, workSessions, reviewCheckpoints, agentRegistry, eventStore, continuationManager, dispatchOutbox, missionLedger, supervisorRuns, agentMessages, liveWaiters, scheduledJobs, reviewRoutes, reviewThreads, onScheduledJobCreated: () => scheduledJobRuntimeRef?.wake() },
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
    close: async () => {
      const peerJobRoutesHandle = (peerApp?.locals as { peerJobRoutesHandle?: { close?: () => Promise<void> } } | undefined)?.peerJobRoutesHandle;
      await peerJobRoutesHandle?.close?.();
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
  const buildMeta = readBuildIdentity(join(dirname(fileURLToPath(import.meta.url)), "build-meta.json"));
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
