/**
 * `kontrol webui status` live readiness and qualification status projection.
 */
import { loadConfig } from "../../config.js";
import { openDatabase } from "../../db/client.js";
import { resolveActiveGeneration } from "../../deployment/active-generation.js";
import { RuntimeQualificationReceiptStore } from "../../qualification/runtime-receipts.js";
import { loadKontrolFiles } from "../../user-config.js";
import { buildLoopbackProbeHeaders, readCliFlag } from "./setup.js";

export async function runWebUiStatus(
  env: NodeJS.ProcessEnv = process.env,
  args: string[] = [],
): Promise<{
  activeBuildId?: string;
  activeGenerationSource?: string;
  provider: string;
  settlementMode: "reviewer_only" | "delivery_scoped_client";
  mode?: string;
  returnPathPrincipalId?: string;
  connectorIdentity?: string;
  decisionMode: "deterministic" | "webui_guarded";
  readyToQualify: boolean;
  qualified: boolean;
  qualifiedForProduction: boolean;
  browserProfileId: string;
  secretConfigured: boolean;
  tunnelComponentConfigured: boolean;
  tunnelComponentRequired: boolean;
  serverReachable: boolean;
  webuiProbeAuthorized: boolean;
  webuiTransportReady: boolean;
  serverOnline: boolean;
  readinessLayers?: {
    browserTransportReady: boolean;
    providerAuthReady: boolean;
    projectPolicyReady: boolean;
    returnPathAuthenticated: boolean;
    catalogDiscovered: boolean;
    catalogCompatible: boolean;
    protocolRoundTripQualified: boolean;
    workerDispatchReady: boolean;
  };
  readyz?: {
    ready: boolean;
    provider?: string;
    mode?: string;
    settlementMode?: "reviewer_only" | "delivery_scoped_client";
    toolSurfaceAssurance?: "qualified" | "discovered_current" | "incompatible" | "unknown";
    catalogAssurance?: Record<string, unknown>;
    signals?: Record<string, boolean>;
    failures?: string[];
    buildId?: string;
    webuiSubjectFingerprint?: string;
  };
}> {
  const files = loadKontrolFiles(env);
  const cfgForState = (() => {
    try { return loadConfig(env); } catch { return undefined; }
  })();
  const activeGen = resolveActiveGeneration({ stateDir: env.KONTROL_STATE_DIR?.trim() || undefined, env })
    ?? resolveActiveGeneration({ stateDir: cfgForState?.stateDir, env });
  const decisionMode = files.config.supervisorDecisionMode ?? "deterministic";
  const rawSettlement = readCliFlag(args, "--settlement-mode")
    ?? files.config.webuiSettlementMode
    ?? env.KONTROL_WEBUI_SETTLEMENT_MODE?.trim()
    ?? "reviewer_only";
  const settlementMode: "reviewer_only" | "delivery_scoped_client" =
    rawSettlement === "delivery_scoped_client" ? "delivery_scoped_client" : "reviewer_only";
  const provider = (
    readCliFlag(args, "--provider")
    ?? files.config.webuiProvider
    ?? env.KONTROL_WEBUI_PROVIDER
    ?? "chatgpt"
  ).trim().toLowerCase();
  const requestedMode = readCliFlag(args, "--mode");
  const perProviderCfg = files.config.webuiReturnPaths?.[provider];
  const returnPathPrincipalId =
    readCliFlag(args, "--principal-id")
    ?? (settlementMode === "delivery_scoped_client"
      ? (perProviderCfg?.authenticatedPrincipalId ?? files.config.webuiReturnPathPrincipalId ?? env.KONTROL_WEBUI_RETURN_PATH_PRINCIPAL_ID?.trim())
      : undefined);
  const connectorIdentity =
    readCliFlag(args, "--connector-id")
    ?? (settlementMode === "delivery_scoped_client"
      ? (perProviderCfg?.connectorIdentity ?? files.config.webuiConnectorIdentity ?? env.KONTROL_WEBUI_CONNECTOR_IDENTITY?.trim())
      : undefined);

  let qualified = false;
  const browserProfileId = files.config.webuiBrowserProfileId ?? "none";
  const secretConfigured = Boolean(files.auth.webuiReviewerSecret && files.auth.webuiReviewerSecret.length >= 32);
  const probeHeaders = buildLoopbackProbeHeaders(files, env);
  const webuiTunnel = (files.config.serviceComponents ?? []).find((c) => c.name === "webui-tunnel");

  const host = files.config.host ?? "127.0.0.1";
  const port = files.config.port ?? 7676;
  const localHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const healthzUrl = `http://${localHost}:${port}/healthz`;
  const readyzParams = new URLSearchParams({ provider, settlementMode });
  if (requestedMode) readyzParams.set("mode", requestedMode);
  if (returnPathPrincipalId) readyzParams.set("principalId", returnPathPrincipalId);
  if (connectorIdentity) readyzParams.set("connectorIdentity", connectorIdentity);
  const readyzUrl = `http://${localHost}:${port}/internal/webui-readyz?${readyzParams.toString()}`;

  let serverReachable = false;
  try {
    const healthRes = await fetch(healthzUrl, { signal: AbortSignal.timeout(1500) });
    serverReachable = healthRes.ok;
  } catch {
    serverReachable = false;
  }

  let webuiProbeAuthorized = false;
  let webuiTransportReady = false;
  let readinessLayers: {
    browserTransportReady: boolean;
    providerAuthReady: boolean;
    projectPolicyReady: boolean;
    returnPathAuthenticated: boolean;
    catalogDiscovered: boolean;
    catalogCompatible: boolean;
    protocolRoundTripQualified: boolean;
    workerDispatchReady: boolean;
  } | undefined;
  let readyz: {
    ready: boolean;
    provider?: string;
    mode?: string;
    settlementMode?: "reviewer_only" | "delivery_scoped_client";
    toolSurfaceAssurance?: "qualified" | "discovered_current" | "incompatible" | "unknown";
    catalogAssurance?: Record<string, unknown>;
    signals?: Record<string, boolean>;
    failures?: string[];
    buildId?: string;
    webuiSubjectFingerprint?: string;
  } | undefined;
  if (probeHeaders) {
    try {
      const res = await fetch(readyzUrl, {
        headers: probeHeaders,
        signal: AbortSignal.timeout(1500),
      });
      serverReachable = true;
      if (res.status !== 401 && res.status !== 403) {
        webuiProbeAuthorized = true;
        const json = await res.json() as any;
        readyz = {
          ready: json.ready === true,
          provider: typeof json.provider === "string" ? json.provider : provider,
          mode: typeof json.mode === "string" ? json.mode : requestedMode,
          settlementMode: json.settlementMode === "delivery_scoped_client" ? "delivery_scoped_client" : "reviewer_only",
          toolSurfaceAssurance: typeof json.toolSurfaceAssurance === "string" ? json.toolSurfaceAssurance : undefined,
          catalogAssurance: json.catalogAssurance && typeof json.catalogAssurance === "object" ? json.catalogAssurance : undefined,
          signals: json.signals,
          failures: json.failures,
          buildId: typeof json.buildId === "string" ? json.buildId : undefined,
          webuiSubjectFingerprint: typeof json.webuiSubjectFingerprint === "string" ? json.webuiSubjectFingerprint : undefined,
        };
        webuiTransportReady = readyz.ready === true;
        if (typeof json.qualified === "boolean") {
          qualified = json.qualified;
        } else if (readyz.buildId && readyz.webuiSubjectFingerprint) {
          try {
            const cfg = loadConfig(env);
            const db = openDatabase(cfg.stateDir);
            try {
              qualified = Boolean(new RuntimeQualificationReceiptStore(db.db).current({
                kind: "webui_round_trip",
                buildId: readyz.buildId,
                subjectFingerprint: readyz.webuiSubjectFingerprint,
                toolSurfaceVersion: typeof json.toolSurfaceVersion === "string" ? json.toolSurfaceVersion : undefined,
              }));
            } finally {
              db.close();
            }
          } catch {
            qualified = false;
          }
        }
        const rawLayers = json.readinessLayers && typeof json.readinessLayers === "object" ? json.readinessLayers : {};
        const rawCatalog = json.catalogAssurance && typeof json.catalogAssurance === "object" ? json.catalogAssurance : {};
        readinessLayers = {
          browserTransportReady: rawLayers.browserTransportReady === true,
          providerAuthReady: rawLayers.providerAuthReady === true,
          projectPolicyReady: rawLayers.projectPolicyReady === true,
          returnPathAuthenticated: rawCatalog.returnPathAuthenticated === true,
          catalogDiscovered: rawCatalog.catalogDiscovered === true,
          catalogCompatible: rawCatalog.catalogCompatible === true,
          protocolRoundTripQualified: qualified || rawCatalog.protocolRoundTripQualified === true,
          workerDispatchReady: rawLayers.workerDispatchReady === true,
        };
      }
    } catch {
      // Leave serverReachable as observed from /healthz.
    }
  }

  const activeBuildId = readyz?.buildId ?? activeGen?.buildId ?? env.KONTROL_CLI_RESOLVED_BUILD_ID;
  const readyToQualify = webuiTransportReady;
  const qualifiedForProduction = readyToQualify && qualified;

  return {
    ...(activeBuildId ? { activeBuildId } : {}),
    ...(activeGen?.source ? { activeGenerationSource: activeGen.source } : {}),
    provider: readyz?.provider ?? provider,
    settlementMode: readyz?.settlementMode ?? settlementMode,
    ...(readyz?.mode ?? requestedMode ? { mode: readyz?.mode ?? requestedMode } : {}),
    ...(returnPathPrincipalId ? { returnPathPrincipalId } : {}),
    ...(connectorIdentity ? { connectorIdentity } : {}),
    decisionMode,
    readyToQualify,
    qualified,
    qualifiedForProduction,
    browserProfileId,
    secretConfigured,
    tunnelComponentConfigured: Boolean(webuiTunnel),
    tunnelComponentRequired: Boolean(webuiTunnel?.required),
    serverReachable,
    webuiProbeAuthorized,
    webuiTransportReady,
    serverOnline: serverReachable,
    ...(readinessLayers ? { readinessLayers } : {}),
    ...(readyz ? { readyz } : {}),
  };
}
