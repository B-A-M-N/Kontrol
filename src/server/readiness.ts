/**
 * Liveness and readiness endpoints: /healthz, /core-readyz, /readyz.
 * Extracted verbatim from src/server.ts (P1.2); the createServer closures
 * become an explicit dependency object.
 */
import type { ServerConfig } from "../config.js";
import { LATEST_SCHEMA_VERSION } from "../db/migrations.js";
import { policyCanAsk } from "../policy.js";
import { readRuntimeIdentity } from "../runtime-identity.js";
import type { Request, Response } from "express";

export type ReadinessCheck = {
  ok: boolean;
  detail?: string;
  agents?: unknown[];
  profile?: "workspace_only" | "acp_enabled" | "native_orchestration" | "webui_supervised";
  signals?: {
    coreReady: boolean;
    tunnelReady: boolean;
    acpConfigured: boolean;
    requiredAdaptersRunning: boolean;
    agentsRegistered: boolean;
    agentsDispatchable: boolean;
    supervisorDecisionMode?: "deterministic" | "webui_guarded";
    webuiReviewerCredentialConfigured?: boolean;
    webuiBrowserControllerAvailable?: boolean;
    defaultBrowserProfileConfigured?: boolean;
    defaultBrowserProfileExists?: boolean;
    defaultBrowserProfileAuthState?: string;
    webuiProjectAdapterAvailable?: boolean;
    webuiToolSurfaceAssurance?: "qualified" | "discovered_current" | "incompatible" | "unknown";
    webuiToolSurfaceQualified?: boolean;
    webuiSupervisorTransportReady?: boolean;
    browserAutomationConfigured?: boolean;
    webuiSupervisorReady?: boolean;
    hostActionsAvailable: boolean;
    approvalUIReady: boolean;
    approvalUIQualified: boolean;
    approvalUIState: "qualified" | "ready_unqualified" | "unready";
    /** @deprecated Kept as alias for approvalUIQualified; readiness alone is never operational qualification. */
    approvalUIOperational: boolean;
    workerDispatchReady?: boolean;
    reviewRoundTripReady: boolean;
    reviewRoundTripQualified: boolean;
    reviewRoundTripState?: "qualified" | "ready_unqualified" | "unready";
    providerConfigState?: "matched" | "drifted" | "unknown";
    providerConfigDrift?: boolean;
  };
};
export interface AgentDispatchabilityEvidence {
  dispatchable: boolean;
  checkedAt: string;
  failureCategory?: string;
  executionCapabilities?: string[];
}

export interface ReadinessDeps {
  readonly config: ServerConfig;
  databaseProbe(): void;
  schemaVersion(): number;
  schemaContract(): { ok: boolean; detail: string };
  executionAdmissionStats(): { active: number; activeWeight: number; availableWeight: number; queued: number; maxInflight: number };
  workspaceRegistryInitialized(): boolean;
  reviewSubsystemInitialized(): boolean;
  acpDispatcherInitialized(): boolean;
  buildId(): string | undefined;
  listAgents(): Array<{ name: string; url?: string; role?: string; alive?: boolean }>;
  probeAgentDispatchability(url: string): Promise<AgentDispatchabilityEvidence>;
  inspectWebUiTransportReadiness?: () => {
    browserControllerAvailable: boolean;
    projectAdapterAvailable: boolean;
    defaultBrowserProfileConfigured: boolean;
    defaultBrowserProfileExists: boolean;
    defaultBrowserProfileAuthState?: string;
    toolSurfaceAssurance: "qualified" | "discovered_current" | "incompatible" | "unknown";
  };
  /** Qualification is NOT readiness. These hooks consult durable, build-bound
   * receipts produced by live UATs; absent hooks mean unqualified. */
  qualificationCurrent?: (args: {
    kind: "webui_round_trip" | "workspace_app_human_control" | "reviewed_task_real_agent";
    buildId: string;
    subjectFingerprint: string;
  }) => boolean;
  webuiQualificationSubjectFingerprint?: () => string | undefined;
  approvalQualificationSubjectFingerprint?: () => string | undefined;
  inspectProviderConfigReadiness?: () => {
    providerConfigState: "matched" | "drifted" | "unknown";
    providerConfigDrift: boolean;
  } | undefined;
  admissionRecoveryHealth?: () => {
    resumed: number;
    compensated: number;
    reconciled: number;
    skippedLive: number;
    retryDeferred: number;
    cleanupPending: number;
    eventDeliveryPending: number;
    eventDeliveryFailures: number;
    inconsistent: number;
    unrecoverable: number;
    lastAttemptAt?: string;
    lastSuccessfulRecoveryAt?: string;
  };
}

/** Cache protocol probes briefly and coalesce concurrent readiness requests. */
export function createCachedAgentDispatchabilityProbe(
  probe: (url: string) => Promise<AgentDispatchabilityEvidence>,
  ttlMs = 10_000,
): (url: string) => Promise<AgentDispatchabilityEvidence> {
  const cache = new Map<string, { cachedAt: number; evidence: AgentDispatchabilityEvidence }>();
  const inFlight = new Map<string, Promise<AgentDispatchabilityEvidence>>();
  return (url) => {
    const cached = cache.get(url);
    if (cached && Date.now() - cached.cachedAt < ttlMs) return Promise.resolve(cached.evidence);
    const current = inFlight.get(url);
    if (current) return current;
    const request = probe(url).catch(() => ({
      dispatchable: false,
      checkedAt: new Date().toISOString(),
      failureCategory: "probe_failed",
    })).then((evidence) => {
      cache.set(url, { cachedAt: Date.now(), evidence });
      return evidence;
    }).finally(() => inFlight.delete(url));
    inFlight.set(url, request);
    return request;
  };
}

export async function readinessChecks(deps: ReadinessDeps, req: Request, includeAgents: boolean): Promise<Record<string, ReadinessCheck>> {
  const { config } = deps;
  const checks: Record<string, ReadinessCheck> = {};
  const runtime = readRuntimeIdentity(config.stateDir);
  let schemaVersion = 0;
  try {
    deps.databaseProbe();
    checks.database = { ok: true, detail: "bounded query ok" };
  } catch (error) {
    checks.database = { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
  try {
    // A recorded migration version alone cannot detect historical migration
    // source edits applied after a live database already recorded the version.
    schemaVersion = deps.schemaVersion();
    const contract = deps.schemaContract();
    checks.schema = {
      ok: schemaVersion === LATEST_SCHEMA_VERSION && contract.ok,
      detail: `version=${schemaVersion} expected=${LATEST_SCHEMA_VERSION}; ${contract.detail}`,
    };
  } catch (error) {
    checks.schema = { ok: false, detail: error instanceof Error ? error.message : "schema contract query failed" };
  }
  // Full integrity scans are intentionally absent from readiness. They run
  // in a separate worker and are exposed through authenticated diagnostics;
  // a stale/slow diagnostic must not make a serving core fail closed.
  checks.mcpHandler = { ok: true, detail: `HTTP handler is serving ${includeAgents ? "/readyz" : "/core-readyz"}` };
  const executionAdmission = deps.executionAdmissionStats();
  checks.mcpExecutionAdmission = {
    // Busy execution is healthy and must not make readiness flap. This
    // check only detects an impossible accounting state that would strand
    // capacity (negative counters or weight beyond the configured budget).
    ok: executionAdmission.active >= 0
      && executionAdmission.activeWeight >= 0
      && executionAdmission.activeWeight <= executionAdmission.maxInflight,
    detail: `active=${executionAdmission.active}; activeWeight=${executionAdmission.activeWeight}; availableWeight=${executionAdmission.availableWeight}; queued=${executionAdmission.queued}`,
  };
  checks.workspaceRegistry = { ok: deps.workspaceRegistryInitialized(), detail: "workspace registry initialized" };
  checks.reviewSubsystem = { ok: deps.reviewSubsystemInitialized(), detail: "review managers initialized" };
  checks.acpBridge = { ok: !config.acpEnabled || deps.acpDispatcherInitialized(), detail: config.acpEnabled ? "dispatcher initialized" : "ACP disabled" };
  if (deps.admissionRecoveryHealth) {
    const admHealth = deps.admissionRecoveryHealth();
    checks.admissionRecovery = {
      ok: admHealth.unrecoverable === 0 && admHealth.inconsistent === 0,
      detail: `resumed=${admHealth.resumed}; compensated=${admHealth.compensated}; reconciled=${admHealth.reconciled}; skippedLive=${admHealth.skippedLive}; retryDeferred=${admHealth.retryDeferred}; cleanupPending=${admHealth.cleanupPending}; inconsistent=${admHealth.inconsistent}; unrecoverable=${admHealth.unrecoverable}; eventDeliveryPending=${admHealth.eventDeliveryPending}; eventDeliveryFailures=${admHealth.eventDeliveryFailures}${admHealth.lastAttemptAt ? `; lastAttempt=${admHealth.lastAttemptAt}` : ""}${admHealth.lastSuccessfulRecoveryAt ? `; lastSuccess=${admHealth.lastSuccessfulRecoveryAt}` : ""}`,
    };
  }
  // Configuration-level proof that ask-capable policies have a reviewer
  // credential source. loadConfig already rejects tunnel+ask-without-secret,
  // so this can only fail for non-tunnel modes whose credential wiring is
  // broken at runtime; report it as a first-class readiness check either way
  // so an operator sees the approval boundary's posture without reading
  // startup logs.
  const askCapable = policyCanAsk(config.policy);
  checks.approvalReviewerConfig = {
    ok: !askCapable || config.authMode !== "tunnel" || Boolean(config.tunnelReviewerSecret),
    detail: askCapable
      ? `policy can produce approvals; reviewer credential configured (authMode=${config.authMode})`
      : "policy cannot produce approvals; reviewer credential not required",
  };
  const buildMetaBuildId = deps.buildId();
  checks.build = {
    // Source-mode `tsx src/cli.ts serve` has no embedded build-meta.json;
    // its explicit `dev` identity is still valid. Release artifacts must
    // continue to match their immutable embedded build ID exactly.
    ok: Boolean(runtime) && (!buildMetaBuildId
      ? runtime?.buildId === "dev"
      : runtime?.buildId === buildMetaBuildId),
    detail: `expected=${buildMetaBuildId ?? "missing"} live=${runtime?.buildId ?? "missing"}`,
  };

  if (!includeAgents) {
    checks.agents = { ok: true, detail: "agent checks deferred to strict /readyz" };
    return checks;
  }

  // P1 #16: public readiness is deterministic from server configuration
  // alone. Query-string agent selection was removed — arbitrary "check
  // these agents" requests could replace the configured requirement set.
  // Diagnostics/doctor tooling covers ad-hoc agent checks instead.
  const configuredAgents = config.acpKnownAgents;
  const registeredAgents = deps.listAgents();
  // P1 #12 review note: an empty configured list with zero registered
  // workers is a legitimate deployment posture ("no ACP workers wanted"),
  // not a readiness failure. Strict /readyz only fails when the operator
  // has *configured* required agents that are absent/unhealthy.
  const agentResults = await Promise.all(configuredAgents.map(async (required) => {
    const found = registeredAgents.find((agent) => agent.name === required.name);
    const urlMatches = !required.url || found?.url === required.url;
    const probe = found?.alive && found.role === "agent" && urlMatches && found.url
      ? await deps.probeAgentDispatchability(found.url)
      : undefined;
    const requiredCapabilities = required.requiredExecutionCapabilities ?? [];
    const availableCapabilities = new Set(probe?.executionCapabilities ?? []);
    const missingCapabilities = probe?.dispatchable
      ? requiredCapabilities.filter((capability) => !availableCapabilities.has(capability))
      : [];
    const protocolReady = probe?.dispatchable === true && missingCapabilities.length === 0;
    const dispatchable = Boolean(found?.alive && found.role === "agent" && urlMatches && protocolReady);
    return {
      name: required.name,
      expectedUrl: required.url,
      registeredUrl: found?.url,
      registered: Boolean(found),
      role: found?.role,
      protocolReady,
      dispatchable,
      probeCheckedAt: probe?.checkedAt,
      requiredExecutionCapabilities: requiredCapabilities,
      missingExecutionCapabilities: missingCapabilities,
      failureCategory: probe?.failureCategory
        ?? (missingCapabilities.length > 0 ? "required_capability_missing"
        : !found ? "not_registered"
        : !found.alive ? "registration_expired"
        : !urlMatches ? "url_mismatch"
        : found.role !== "agent" ? "not_worker_agent" : undefined),
      degraded: !dispatchable,
      healthy: dispatchable,
      alive: Boolean(found?.alive),
    };
  }));
  const deploymentProfile: "workspace_only" | "acp_enabled" | "native_orchestration" | "webui_supervised" =
    config.deploymentProfile === "webui_supervised"
      ? "webui_supervised"
      : config.deploymentProfile === "native_orchestration"
        ? "native_orchestration"
        : configuredAgents.length > 0 || config.deploymentProfile === "acp_enabled"
          ? "acp_enabled"
          : "workspace_only";
  const allAgentsHealthy = agentResults.every((agent) => agent.healthy);
  const requiresWorkerAgents =
    deploymentProfile === "native_orchestration"
    || deploymentProfile === "acp_enabled"
    || deploymentProfile === "webui_supervised";
  const agentsOk = requiresWorkerAgents
    ? configuredAgents.length > 0 && allAgentsHealthy
    : allAgentsHealthy;
  const anyRegistered = registeredAgents.some((agent) => agent.role === "agent" && agent.alive);
  const anyDispatchable = agentResults.some((agent) => agent.dispatchable);
  const coreReady = Object.values(checks).every((c) => c.ok);
  const tunnelReady = config.authMode === "tunnel" ? Boolean(checks.approvalReviewerConfig?.ok) : true;
  const acpConfigured = configuredAgents.length > 0;
  const requiredAdaptersRunning = acpConfigured ? allAgentsHealthy : false;
  const agentsRegistered = acpConfigured ? agentResults.every((a) => a.registered) : anyRegistered;
  const agentsDispatchable = acpConfigured ? allAgentsHealthy : anyDispatchable;
  const webuiReviewerCredentialConfigured = Boolean(config.webuiReviewerSecret);
  const browserAutomationConfigured = Boolean(config.webuiBrowserProfileId || config.reviewBrowserChromePath);
  const webuiTransport = deps.inspectWebUiTransportReadiness?.() ?? {
    browserControllerAvailable: false,
    projectAdapterAvailable: false,
    defaultBrowserProfileConfigured: Boolean(config.webuiBrowserProfileId),
    defaultBrowserProfileExists: false,
    defaultBrowserProfileAuthState: undefined,
    toolSurfaceAssurance: "unknown" as const,
  };
  const webuiToolSurfaceQualified = webuiTransport.toolSurfaceAssurance === "qualified";
  const webuiToolSurfaceReady = webuiToolSurfaceQualified
    || webuiTransport.toolSurfaceAssurance === "discovered_current";
  const webuiSupervisorTransportReady = Boolean(
    webuiReviewerCredentialConfigured
    && webuiTransport.browserControllerAvailable
    && webuiTransport.projectAdapterAvailable
    && webuiTransport.defaultBrowserProfileExists
    && webuiTransport.defaultBrowserProfileAuthState === "authenticated"
    && webuiToolSurfaceReady,
  );
  const webuiSupervisorReady = Boolean(
    coreReady
    && acpConfigured
    && agentsDispatchable
    && (checks.reviewSubsystem?.ok ?? false)
    && webuiSupervisorTransportReady,
  );

  const reviewRoundTripReady = Boolean(coreReady && acpConfigured && agentsDispatchable);
  const webuiSubjectFingerprint = deps.webuiQualificationSubjectFingerprint?.();
  const reviewRoundTripQualified = Boolean(
    deps.buildId()
    && webuiSubjectFingerprint
    && deps.qualificationCurrent?.({
      kind: "webui_round_trip",
      buildId: deps.buildId()!,
      subjectFingerprint: webuiSubjectFingerprint!,
    }),
  );
  const approvalUIReady = Boolean(
    (checks.reviewSubsystem?.ok ?? false)
    && (Boolean(config.acpReviewerSecret) || Boolean(config.tunnelReviewerSecret) || config.authMode === "oauth"),
  );
  const approvalSubjectFingerprint = deps.approvalQualificationSubjectFingerprint?.();
  const approvalUIQualified = Boolean(
    deps.buildId()
    && approvalSubjectFingerprint
    && deps.qualificationCurrent?.({
      kind: "workspace_app_human_control",
      buildId: deps.buildId()!,
      subjectFingerprint: approvalSubjectFingerprint!,
    }),
  );
  const approvalUIState: "qualified" | "ready_unqualified" | "unready" = approvalUIQualified
    ? "qualified"
    : approvalUIReady
      ? "ready_unqualified"
      : "unready";
  const providerReadiness = deps.inspectProviderConfigReadiness?.();

  checks.agents = {
    ok: deploymentProfile === "webui_supervised"
      ? Boolean(agentsOk && (checks.reviewSubsystem?.ok ?? false) && webuiSupervisorTransportReady)
      : agentsOk,
    profile: deploymentProfile,
    detail: configuredAgents.length > 0
      ? (deploymentProfile === "webui_supervised" && !webuiSupervisorTransportReady
        ? "WebUI supervised transport not ready (requires authenticated browser profile, project adapter, and webui reviewer credential)"
        : "required agents checked")
      : requiresWorkerAgents
        ? `ACP unavailable: ${deploymentProfile} profile has no workers configured`
        : "ACP unavailable: no workers configured",
    agents: agentResults,
    signals: {
      coreReady,
      tunnelReady,
      acpConfigured,
      requiredAdaptersRunning,
      agentsRegistered,
      agentsDispatchable,
      supervisorDecisionMode: config.supervisorDecisionMode,
      webuiReviewerCredentialConfigured,
      webuiBrowserControllerAvailable: webuiTransport.browserControllerAvailable,
      defaultBrowserProfileConfigured: webuiTransport.defaultBrowserProfileConfigured,
      defaultBrowserProfileExists: webuiTransport.defaultBrowserProfileExists,
      defaultBrowserProfileAuthState: webuiTransport.defaultBrowserProfileAuthState,
      webuiProjectAdapterAvailable: webuiTransport.projectAdapterAvailable,
      webuiToolSurfaceAssurance: webuiTransport.toolSurfaceAssurance,
      webuiToolSurfaceQualified,
      webuiSupervisorTransportReady,
      browserAutomationConfigured,
      webuiSupervisorReady,
      hostActionsAvailable: checks.mcpHandler?.ok ?? false,
      approvalUIReady,
      approvalUIQualified,
      approvalUIState,
      approvalUIOperational: approvalUIQualified,
      workerDispatchReady: Boolean(coreReady && acpConfigured && agentsDispatchable),
      reviewRoundTripReady: Boolean(coreReady && acpConfigured && agentsDispatchable),
      reviewRoundTripQualified: reviewRoundTripQualified,
      reviewRoundTripState: reviewRoundTripQualified ? "qualified" : (reviewRoundTripReady ? "ready_unqualified" : "unready"),
      ...(providerReadiness
        ? {
            providerConfigState: providerReadiness.providerConfigState,
            providerConfigDrift: providerReadiness.providerConfigDrift,
          }
        : {}),
    },
  };
  return checks;
}

export function sendReadiness(res: Response, checks: Record<string, ReadinessCheck>, approvalInteractive: boolean): void {
  const ready = Object.values(checks).every((check) => check.ok);
  const publicChecks = Object.fromEntries(Object.entries(checks).map(([name, check]) => [name, { ok: check.ok }]));
  res.setHeader("Cache-Control", "no-store");
  res.status(ready ? 200 : 503).json({
    ok: ready,
    ready,
    name: "kontrol",
    // Non-sensitive policy posture so probes can decide whether the
    // reviewer path is part of the readiness contract without guessing
    // from environment variables.
    approvalInteractive,
    checks: publicChecks,
  });
}

export function healthz(res: Response): void {
  // Keep unauthenticated liveness deliberately minimal. Build/runtime
  // identity, process details, session counts, and workflow diagnostics
  // belong behind readiness/diagnostics controls.
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ok: true,
    name: "kontrol",
  });
}
