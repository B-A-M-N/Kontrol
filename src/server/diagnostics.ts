/**
 * Loopback-only authenticated /diagnostics endpoint and snapshot-store
 * telemetry. Extracted verbatim from src/server.ts (P1.2); the createServer
 * closures become an explicit dependency object.
 */
import { execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerConfig } from "../config.js";
import { LATEST_SCHEMA_VERSION } from "../db/migrations.js";
import { requestIp, sessionIdPrefix } from "../logger.js";
import type { McpSessionLifecycle } from "./mcp-session-lifecycle.js";
import type { McpPolicyWaiterRegistry } from "./policy-waiters.js";
import type { McpSessionState, WorkspaceAppResourceMetrics } from "./mcp-session-state.js";
import type { McpAdmission } from "./mcp-admission.js";
import type { ExpiredMcpOperationTracker } from "./mcp-expired-operations.js";
import type { McpOperationDiagnostics } from "./mcp-operation-diagnostics.js";
import type { McpQualificationEvidenceJournal } from "./mcp-qualification-evidence.js";
import type { Request, Response } from "express";
import { toolListCacheDiagnostics } from "../mcp-tool-list-cache.js";
import { resolveReleaseBuildMeta } from "../build-identity.js";
import { resolveGenerationAuthority } from "../deployment-authority.js";
import { readMcpToolSurface } from "../mcp/tool-names.js";
import { readIngressManagementProjection } from "../ingress/ingress-tools.js";
import type { ApprovalPresentationDiagnostics } from "../approval-presentation.js";

export interface DiagnosticsDeps {
  readonly config: ServerConfig;
  readonly mcpSessions: Map<string, McpSessionState>;
  readonly mcpAdmission: McpAdmission;
  readonly mcpWaiterAdmission: McpAdmission;
  readonly mcpResourceAdmission: McpAdmission;
  readonly expiredMcpOperations: ExpiredMcpOperationTracker;
  readonly operationDiagnostics: McpOperationDiagnostics;
  readonly qualificationEvidence: McpQualificationEvidenceJournal;
  readonly sessionLifecycle: McpSessionLifecycle;
  readonly policyWaiters: McpPolicyWaiterRegistry;
  readonly workspaceAppResourceMetrics: WorkspaceAppResourceMetrics;
  readonly workspaceStateMapTelemetry?: () => Record<string, number>;
  readonly eventStoreMemoryTelemetry?: () => { available?: boolean; subscribers?: number; subscriberSessions?: number; subscriberWorkspaces?: number; globalSubscribers?: number; telemetryBuffers?: number; };
  readonly mcpConnectionMetrics: {
    unknownSessionRequests: number;
    freshInitializations: number;
    reconnectAttempts: number;
    reconnects: number;
    watcherRequests: number;
    watcherCompletions: number;
    watcherAborts: number;
    responseChannelClosures: number;
    explicitDeletes: number;
    admissionExhaustions: number;
    stalledSseWriters: number;
    transportClosures: number;
    events: Record<string, number>;
    byGeneration: Record<string, Record<string, number>>;
    byTransport: Record<string, Record<string, number>>;
    timeline: Array<Record<string, unknown>>;
  };
  readonly logicalContinuity: { size(): number; snapshot(): unknown };
  readonly startupRecovery: Record<string, unknown>;
  readonly workflowLifecycleRecovery?: () => unknown;
  readonly databaseIntegrity: unknown;
  readonly maintenanceStats: Record<string, unknown>;
  snapshotStoreDiagnostics(): Promise<Record<string, unknown>>;
  degradedAuditSnapshot(): Record<string, unknown>;
  processSessionMetrics(): unknown;
  scheduledJobMetrics?(): unknown;
  countActiveWorkSessions(): number;
  countPendingReviews(): number;
  countAliveAgents(): number;
  /**
   * Override for the module directory used to resolve release build
   * metadata. Production always resolves from the diagnostics module's own
   * location; tests stage a packaged-shaped tree and point here.
   */
  buildMetaModuleDir?: string;
  listPendingApprovals(): Array<{ kind: string; origin?: string; approvalId: string; reattachDeadline?: string }>;
  approvalPresentationDiagnostics(): ApprovalPresentationDiagnostics;
  sqlite(): { prepare?: (sql: string) => { get?: () => unknown } } | undefined;
}

/** Server-owned bounded event-loop sampling state (audit §7). */
const eventLoopMonitor = monitorEventLoopDelay({ resolution: 10 });
eventLoopMonitor.enable();
const diagnosticsProcessStartedAt = performance.now();

function eventLoopTelemetry() {
  eventLoopMonitor.disable();
  eventLoopMonitor.enable();
  const mean = Number.isFinite(eventLoopMonitor.mean) ? eventLoopMonitor.mean / 1_000_000 : undefined;
  const max = Number.isFinite(eventLoopMonitor.max) ? eventLoopMonitor.max / 1_000_000 : undefined;
  const p99 = eventLoopMonitor.percentile(99) / 1_000_000;
  return {
    resolutionMs: 10,
    sampleCount: eventLoopMonitor.count,
    meanMs: mean,
    maxMs: max,
    p99Ms: Number.isFinite(p99) ? p99 : undefined,
    uptimeMs: Math.round(performance.now() - diagnosticsProcessStartedAt),
  };
}

export async function handleDiagnostics(deps: DiagnosticsDeps, req: Request, res: Response): Promise<unknown> {
  const { config, mcpSessions, mcpAdmission, mcpWaiterAdmission, mcpResourceAdmission, sessionLifecycle } = deps;
  const ip = requestIp(req, config.logging.trustProxy) || "";
  if (ip && !ip.startsWith("127.") && !ip.startsWith("::1") && ip !== "::ffff:127.0.0.1") {
    return res.status(403).json({ ok: false, error: "Forbidden: diagnostics is loopback-only" });
  }
  if (!config.diagnosticsSecret) {
    return res.status(404).json({ ok: false, error: "Diagnostics disabled" });
  }
  // Credentials are header-only. Query-string secrets leak through browser
  // history, proxy logs, and referrer metadata.
  const provided = req.header("x-kontrol-diagnostics") || "";
  const expected = config.diagnosticsSecret;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return res.status(403).json({ ok: false, error: "Forbidden: valid X-Kontrol-Diagnostics credential required" });
  }
  const query = req.query as Record<string, unknown>;
  const includeQualificationEvidence = query.qEvidence === "1";
  const qualificationFilters: {
    serverBuildId?: string;
    captureId?: string;
    sessionIdSha256?: string;
    operationId?: string;
  } = {};
  if (includeQualificationEvidence) {
    const filterFields = [
      ["qBuild", "serverBuildId", 256],
      ["qCapture", "captureId", 256],
      ["qSession", "sessionIdSha256", 64],
      ["qOperation", "operationId", 128],
    ] as const;
    for (const [queryKey, filterKey, maxLength] of filterFields) {
      const raw = query[queryKey];
      if (raw === undefined) continue;
      if (typeof raw !== "string" || raw.length === 0 || raw.length > maxLength) {
        return res.status(400).json({ ok: false, error: `Invalid ${queryKey} qualification evidence filter` });
      }
      if (filterKey === "sessionIdSha256" && !/^[a-f0-9]{64}$/.test(raw)) {
        return res.status(400).json({ ok: false, error: `Invalid ${queryKey} qualification evidence filter` });
      }
      qualificationFilters[filterKey] = raw;
    }
  }
  try {
    const sqlite = deps.sqlite();
    let dbSizeBytes = 0;
    let walSizeBytes = 0;
    let eventLogCount = 0;
    let outputDeltaCount = 0;
    let thoughtDeltaCount = 0;
    let schemaVersion = 1;
    if (sqlite && sqlite.prepare) {
      try {
        // P1 #47: Use filesystem stat for accurate DB + WAL size
        const dbPath = join(config.stateDir, "kontrol.sqlite");
        try {
          const st = statSync(dbPath);
          dbSizeBytes = st.size;
        } catch { /* ignore */ }
        try {
          const st = statSync(`${dbPath}-wal`);
          walSizeBytes = st.size;
        } catch { /* ignore */ }
      } catch { /* ignore */ }
      try {
        const r = sqlite.prepare("select count(*) as c from event_log").get?.();
        eventLogCount = typeof r === "object" && r !== null && "c" in r ? (r as { c: number }).c : 0;
        const od = sqlite.prepare("select count(*) as c from event_log where type = 'agent.run.output_delta'").get?.();
        outputDeltaCount = typeof od === "object" && od !== null && "c" in od ? (od as { c: number }).c : 0;
        const td = sqlite.prepare("select count(*) as c from event_log where type = 'agent.run.thought_delta'").get?.();
        thoughtDeltaCount = typeof td === "object" && td !== null && "c" in td ? (td as { c: number }).c : 0;
      } catch { /* ignore */ }
      // P1 #48: Query actual schema version
      try {
        const sv = sqlite.prepare("select max(version) as v from kontrol_schema_migrations").get?.();
        schemaVersion = typeof sv === "object" && sv !== null && "v" in sv ? (sv as { v: number }).v : 1;
      } catch { schemaVersion = 1; }
    }

    // P1 #49: Use cheap count APIs instead of expensive hydration
    const activeWorkSessions = deps.countActiveWorkSessions();
    const pendingReviews = deps.countPendingReviews();
    const activeAcps = deps.countAliveAgents();
    const totalMcpSessions = mcpSessions?.size ?? 0;
    const executionAdmission = mcpAdmission.getStats();
    const waiterAdmission = mcpWaiterAdmission.getStats();
    const resourceAdmission = mcpResourceAdmission.getStats();
    const sse = sessionLifecycle.mcpSseDiagnostics();

    // P0 #2: Comprehensive session/heap metrics
    const memUsage = process.memoryUsage();
    const supervisorStatus = (() => {
      try {
        return JSON.parse(readFileSync(join(config.stateDir, "supervisor-status.json"), "utf8")) as Record<string, unknown>;
      } catch {
        // Under Linux systemd (no kontrol-supervisor.mjs), query the real
        // systemd unit NRestarts counter rather than returning undefined or
        // fabricating zero. Fails closed (returns undefined) if systemd
        // telemetry is unavailable or non-numeric.
        if (process.platform !== "linux") return undefined;
        const unitName = (process.env.KONTROL_SYSTEMD_UNIT || "").trim()
          || (() => {
            try {
              const svc = JSON.parse(readFileSync(join(config.stateDir, "service.json"), "utf8")) as { serviceName?: string };
              return typeof svc.serviceName === "string" ? svc.serviceName.trim() : "";
            } catch {
              return "";
            }
          })();
        if (!unitName || !/^kontrol[a-z0-9.-]*\.service$/.test(unitName)) return undefined;
        try {
          const raw = execFileSync("systemctl", ["--user", "show", unitName, "-p", "NRestarts", "--value"], {
            encoding: "utf8",
            timeout: 1_000,
            stdio: ["ignore", "pipe", "ignore"],
            env: {
              PATH: process.env.PATH ?? "/usr/bin:/bin",
              ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
              ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
            },
          }).trim();
          if (!/^\d+$/.test(raw)) return undefined;
          const nRestarts = Number(raw);
          return {
            mode: "systemd",
            unitName,
            state: "healthy",
            totalRestartCount: nRestarts,
            totalRestartFailures: 0,
            components: {
              kontrol: { totalRestartCount: nRestarts },
              tunnel: { totalRestartCount: 0, managedByUnit: false },
              crush: { totalRestartCount: 0, managedByUnit: false },
              hermes: { totalRestartCount: 0, managedByUnit: false },
            },
          };
        } catch {
          return undefined;
        }
      }
    })();
    const generationRecord = (() => {
      try {
        return JSON.parse(readFileSync(join(config.stateDir, "generation.json"), "utf8")) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    })();
    const workspaceStateMapTelemetry = deps.workspaceStateMapTelemetry?.() ?? { available: false };
    const mcpMetrics = {
      created: sessionLifecycle.metrics.created,
      evicted: sessionLifecycle.metrics.evicted,
      current: totalMcpSessions,
      inFlight: [...mcpSessions.values()].reduce((sum, s) => sum + s.inFlightRequests, 0),
      activeLongPolls: [...mcpSessions.values()].reduce((sum, s) => sum + s.activeLongPollCount, 0),
      activePolicyWaiters: [...mcpSessions.values()].reduce((sum, s) => sum + s.activePolicyWaiters, 0),
      activeSseStreams: sse.active,
      activeSseStreamsByClient: sse.byClient,
      policyWaiters: deps.policyWaiters.diagnostics(deps.listPendingApprovals),
      approvalPresentation: deps.approvalPresentationDiagnostics(),
      admission: {
        execution: executionAdmission,
        waiter: waiterAdmission,
        resource: resourceAdmission,
      },
      executionAdmission: {
          ...executionAdmission,
          expiredOperations: deps.expiredMcpOperations.snapshot(),
          capacityRejectionsByTool: sessionLifecycle.mapNumberCounts(sessionLifecycle.capacityRejectionsByTool),
          capacityRejectionsByWeight: sessionLifecycle.mapNumberCounts(sessionLifecycle.capacityRejectionsByWeight),
          lastRejection: sessionLifecycle.lastCapacityRejection(),
      },
      waiterAdmission,
      timing: sessionLifecycle.mcpTimingDiagnostics(mcpWaiterAdmission.getStats().active),
      toolListDescriptorCache: toolListCacheDiagnostics()[0]?.metrics ?? { hits: 0, misses: 0 },
      workspaceAppResources: { ...deps.workspaceAppResourceMetrics },
      memoryPressure: sessionLifecycle.getMemoryPressureState(),
      memoryEstimate: sessionLifecycle.estimateMcpSessionMemoryCost(),
      reuse: sessionLifecycle.mcpSessionReuseMetrics(),
      terminationReasons: sessionLifecycle.mcpSessionTerminationMetrics(),
      connectionRecovery: {
        ...deps.mcpConnectionMetrics,
        timeline: deps.mcpConnectionMetrics.timeline.slice(-500),
      },
      operationDiagnostics: deps.operationDiagnostics.snapshot(),
      ...(includeQualificationEvidence
        ? {
            qualificationEvidence: {
              source: "sqlite",
              records: deps.qualificationEvidence.listRecent({ ...qualificationFilters, limit: 500 }),
              associations: deps.qualificationEvidence.listQualificationAssociations({
                serverBuildId: qualificationFilters.serverBuildId,
                captureId: qualificationFilters.captureId,
                sessionIdSha256: qualificationFilters.sessionIdSha256,
                limit: 500,
              }),
              externalCatalogObservations: qualificationFilters.captureId && qualificationFilters.sessionIdSha256
                ? deps.qualificationEvidence.listExternalCatalogObservations({
                    serverBuildId: qualificationFilters.serverBuildId,
                    captureId: qualificationFilters.captureId,
                    sessionIdSha256: qualificationFilters.sessionIdSha256,
                    limit: 10,
                  })
                : [],
            },
          }
        : {}),
      toolCatalogParity: (() => {
        const sessions = [...mcpSessions.values()];
        const degraded = sessions.filter((session) => session.toolCatalogHandshake?.status !== "accepted");
        return {
          status: sessions.length === 0 ? "unobserved" : degraded.length === 0 ? "matched" : "degraded",
          required: config.mcpToolCatalogAckRequired === true,
          activeSessions: sessions.length,
          matchedSessions: sessions.length - degraded.length,
          degradedSessions: degraded.length,
        };
      })(),
      policy: {
        unusedSessionIdleMs: config.mcpUnusedSessionIdleMs,
        ephemeralSessionIdleMs: config.mcpEphemeralSessionIdleMs,
        reusableSessionIdleMs: config.mcpReusableSessionIdleMs,
        sessionReaperIntervalMs: config.mcpSessionReaperIntervalMs,
        logicalContinuityRetentionMs: config.mcpLogicalContinuityRetentionMs,
        sessionMaxPerClient: config.mcpSessionMaxPerClient,
        sessionReclaimGraceMs: config.mcpSessionReclaimGraceMs,
        sessionSoftCap: config.mcpSessionSoftCap,
        sessionHardCap: config.mcpSessionHardCap,
      },
      // Each entry is a separate transport/context. The aggregate logical
      // client label is deliberately not used as an ownership key.
      sessions: [...mcpSessions.values()]
        .sort((a, b) => a.lastApplicationActivityAt - b.lastApplicationActivityAt)
        .map((state) => ({
          sessionIdPrefix: sessionIdPrefix(state.sessionId),
          sessionIdSha256: createHash("sha256").update(state.sessionId).digest("hex"),
          sessionLabel: state.sessionLabel,
          logicalClientId: state.logicalClientId,
          identitySource: state.identitySource,
          authenticatedRole: state.authenticatedRole,
          authSource: state.authSource,
          conversationId: state.conversationId,
          createdAt: new Date(state.createdAt).toISOString(),
          lastTransportActivityAt: new Date(state.lastTransportActivityAt).toISOString(),
          lastApplicationActivityAt: new Date(state.lastApplicationActivityAt).toISOString(),
          ageMs: Date.now() - state.createdAt,
          idleMs: Date.now() - state.lastApplicationActivityAt,
          transportIdleMs: Date.now() - state.lastTransportActivityAt,
          requestCount: state.requestCount,
          notificationCount: state.notificationCount,
          toolCallCount: state.toolCallCount,
          resourceReadCount: state.resourceReadCount,
          activeLongPollCount: state.activeLongPollCount,
          activeSseStreams: state.activeSseStreams,
          transportAttached: state.transportAttached,
          standaloneSseEstablished: state.standaloneSseEstablished === true,
          deliveryGeneration: state.deliveryGeneration ?? 0,
          activePolicyWaiters: state.activePolicyWaiters,
          inFlightRequests: state.inFlightRequests,
          durableWorkerSession: state.durableWorkerSession,
          lastRpcMethod: state.lastRpcMethod,
          lastToolName: state.lastToolName,
          toolSurfaceVersion: state.toolSurfaceVersion,
          toolCatalogHandshake: state.toolCatalogHandshake ? { ...state.toolCatalogHandshake } : undefined,
          toolCatalogDiscovery: state.toolCatalogDiscovery ? { ...state.toolCatalogDiscovery } : undefined,
          toolCatalogParity: {
            status: state.toolCatalogHandshake?.status === "accepted"
              ? "matched"
              : state.toolCatalogHandshake?.status === "rejected"
                ? "mismatch"
                : "unconfirmed",
            degraded: state.toolCatalogHandshake?.status !== "accepted",
          },
          catalogRefresh: state.catalogRefresh ? { ...state.catalogRefresh } : undefined,
        })),
      perClient: Object.entries([...mcpSessions.values()].reduce((acc, s) => {
        acc[s.logicalClientId] = (acc[s.logicalClientId] || 0) + 1;
        return acc;
      }, {} as Record<string, number>)).map(([client, count]) => ({ client, count })),
      // P1: approval continuity qualification needs to see whether real
      // connector traffic relies on the untrusted clientInfo fallback, which
      // cannot reattach a one-shot approval retry after a transport
      // replacement. Aggregate per identity source, not per session.
      identitySources: [...mcpSessions.values()].reduce((acc, s) => {
        acc[s.identitySource] = (acc[s.identitySource] ?? 0) + 1;
        return acc;
      }, {} as Record<string, number>),
      logicalContinuity: {
        count: deps.logicalContinuity.size(),
        records: deps.logicalContinuity.snapshot(),
      },
    };

    // P1 #51: Report embedded build metadata (immutable artifact identity)
    // rather than the working tree state. Packaged layout keeps
    // build-meta.json at the release root ABOVE server/diagnostics.js, so
    // resolve from the verified release location instead of adjacent to
    // this module; a miss/parse failure/validation mismatch is an explicit
    // diagnostic state, never a silent fallback.
    // The expected build identity comes from the live deployment authority
    // (runtime lock → server identity → committed service manifest). A tmux
    // generation.json record is used only when it is the sole evidence, and a
    // record from another deployment track is reported as historical rather
    // than compared as live authority.
    const generationAuthority = resolveGenerationAuthority(config.stateDir);
    const generationExpectedBuildId = generationAuthority.activeBuildId
      ?? (() => {
        const requested = (generationRecord as Record<string, unknown> | undefined)?.requestedBuildId;
        return typeof requested === "string" && requested.length > 0 ? requested : undefined;
      })();
    const releaseBuild = resolveReleaseBuildMeta({
      moduleDir: deps.buildMetaModuleDir ?? dirname(fileURLToPath(import.meta.url)),
      expectedBuildId: generationExpectedBuildId,
    });
    const buildMeta = releaseBuild.meta as Record<string, unknown> | undefined;
    const mcpToolSurface = readMcpToolSurface();

    return res.json({
      ok: true,
      name: "kontrol",
      // P0.3: build identity comes from the resolved deployment context,
      // never from an ambient process.env read inside a route handler.
      build: buildMeta ?? config.expectedBuildId ?? "dev",
      buildMeta,
      buildMetaStatus: {
        status: releaseBuild.status,
        ...(releaseBuild.expectedBuildId ? { expectedBuildId: releaseBuild.expectedBuildId } : {}),
        ...(releaseBuild.actualBuildId ? { actualBuildId: releaseBuild.actualBuildId } : {}),
      },
      mcpToolSurface,
      schema: schemaVersion,
      schemaExpected: LATEST_SCHEMA_VERSION,
      degradedAudit: deps.degradedAuditSnapshot(),
      dbSizeBytes,
      walSizeBytes,
      eventLogCount,
      outputDeltaCount,
      thoughtDeltaCount,
      activeWorkSessions,
      pendingReviews,
      activeAcps,
      processSessions: deps.processSessionMetrics(),
      scheduledJobs: deps.scheduledJobMetrics?.() ?? { available: false },
      totalMcpSessions,
      mcpSessionMetrics: mcpMetrics,
      startupRecovery: deps.startupRecovery,
      ...(deps.workflowLifecycleRecovery ? { workflowLifecycleRecovery: deps.workflowLifecycleRecovery() } : {}),
      databaseIntegrity: deps.databaseIntegrity,
      maintenance: { ...deps.maintenanceStats },
      snapshotStore: await deps.snapshotStoreDiagnostics(),
      generation: generationRecord,
      generationAuthority: {
        activeBuildId: generationAuthority.activeBuildId,
        generationId: generationAuthority.generationId,
        artifactPath: generationAuthority.artifactPath,
        source: generationAuthority.source,
        instanceId: generationAuthority.instanceId,
        generationRecordSameTrack: generationAuthority.generationRecordSameTrack,
        generationRecordActiveBuildId: generationAuthority.generationRecordActiveBuildId,
        generationRecordStatus: generationAuthority.generationRecordStatus,
        detail: generationAuthority.detail,
      },
      supervisor: supervisorStatus,
      ingress: await readIngressManagementProjection(config),
      heapUsed: memUsage.heapUsed,
      heapTotal: memUsage.heapTotal,
      rss: memUsage.rss,
      external: memUsage.external,
      uptimeMs: Math.round(performance.now()),
      memoryUsage: memUsage,
      memoryTelemetry: {
        eventLoop: eventLoopTelemetry(),
        workspaceStateMaps: workspaceStateMapTelemetry,
        eventStore: deps.eventStoreMemoryTelemetry?.() ?? { available: false },
      },
      pid: process.pid,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
