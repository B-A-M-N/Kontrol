/**
 * `kontrol webui setup` & `kontrol webui enable` — staged operator setup
 * workflow for WebUI-guarded supervision (Items #4, #5).
 *
 * Preparation (`kontrol webui setup`):
 *   - NEVER mutates SQLite offline (respects running server DB ownership &
 *     avoids schema-upgrade crashes against older live DBs).
 *   - Keeps `supervisorDecisionMode: "deterministic"` by default until
 *     explicitly enabled (`--enable` or `kontrol webui enable`).
 *   - Generates a distinct >=32-char `webuiReviewerSecret` in mode-0600
 *     `~/.kontrol/auth.json` (never in config.json).
 *   - Registers a dedicated least-privilege `webui-tunnel` service component
 *     (`kind: "tunnel"`, `authority: "webui"`) in `~/.kontrol/config.json`
 *     using its own profile/tunnel ID.
 *   - Commits config/auth atomically only after all preconditions succeed.
 */
import { spawn } from "node:child_process";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/client.js";
import { resolveActiveGeneration } from "../deployment/active-generation.js";
import { RuntimeQualificationReceiptStore } from "../qualification/runtime-receipts.js";
import {
  deriveWebUiSubjectFingerprint,
  type WebUiSubjectMaterial,
} from "../qualification/runtime-qualification.js";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  evaluateCatalogCompatibility,
  type CatalogCompatibilityReport,
} from "../mcp/catalog-compatibility.js";
import { readMcpToolSurface } from "../mcp/tool-names.js";
import {
  generateWebUiReviewerSecret,
  loadKontrolFiles,
  updateKontrolFilesAtomically,
  writeKontrolAuth,
  writeKontrolConfig,
  type KontrolServiceComponent,
} from "../user-config.js";
import { QualificationProgressReporter } from "./qualification-progress.js";

const WEBUI_TUNNEL_PASSTHROUGH_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  // OpenAI Secure MCP Tunnel control-plane client credentials (never Kontrol human/ACP/OAuth secrets).
  "CONTROL_PLANE_API_KEY",
  "CONTROL_PLANE_ORGANIZATION_ID",
] as const;

/**
 * Construct a minimal, least-privilege child environment for `tunnel-client`
 * running under `kontrol-webui-tunnel.service`.
 *
 * Reads `auth.json` via `loadKontrolFiles()` (inheriting `assertPrivateAuthFile()`),
 * injects ONLY `KONTROL_WEBUI_REVIEWER_SECRET`, and never forwards broad human,
 * ACP, OAuth, or diagnostics credentials.
 */
export function buildWebUiTunnelChildEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const files = loadKontrolFiles(env);
  const webuiSecret = files.auth.webuiReviewerSecret?.trim();
  if (!webuiSecret) {
    throw new Error("Missing webuiReviewerSecret in private ~/.kontrol/auth.json; run 'kontrol webui setup' first.");
  }
  if (webuiSecret.length < 32) {
    throw new Error("webuiReviewerSecret in ~/.kontrol/auth.json must be at least 32 characters.");
  }
  if (files.auth.tunnelReviewerSecret && webuiSecret === files.auth.tunnelReviewerSecret) {
    throw new Error("webuiReviewerSecret must be distinct from tunnelReviewerSecret.");
  }
  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of WEBUI_TUNNEL_PASSTHROUGH_ENV) {
    if (env[key] !== undefined) childEnv[key] = env[key];
  }
  childEnv.KONTROL_WEBUI_REVIEWER_SECRET = webuiSecret;
  return childEnv;
}

export async function runWebUiTunnelRunner(
  tunnelArgs: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const childEnv = buildWebUiTunnelChildEnv(env);
  const bin = env.KONTROL_TUNNEL_CLIENT_BIN?.trim() || "tunnel-client";
  return new Promise<number>((resolveExit, reject) => {
    const child = spawn(bin, tunnelArgs, {
      env: childEnv,
      stdio: "inherit",
    });
    const onSigTerm = () => { child.kill("SIGTERM"); };
    const onSigInt = () => { child.kill("SIGINT"); };
    process.on("SIGTERM", onSigTerm);
    process.on("SIGINT", onSigInt);
    const cleanup = () => {
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);
    };
    child.on("error", (err) => {
      cleanup();
      reject(err);
    });
    child.on("exit", (code, signal) => {
      cleanup();
      if (signal) {
        resolveExit(128);
        return;
      }
      resolveExit(code ?? 1);
    });
  });
}

export interface WebUiSetupResult {
  configPath: string;
  authPath: string;
  browserProfileId: string;
  supervisorDecisionMode: "deterministic" | "webui_guarded";
  secretGenerated: boolean;
  configChanged: boolean;
  authChanged: boolean;
  serviceDefinitionChanged: boolean;
  restartRequired: boolean;
  serviceReinstallRequired: boolean;
  tunnelComponentName: string;
  tunnelProfile: string;
  tunnelId?: string;
}

export function runWebUiSetup(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): WebUiSetupResult {
  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
    const eq = args.find((a) => a.startsWith(`${name}=`));
    return eq ? eq.slice(name.length + 1) : undefined;
  };

  const profileId = (getFlag("--profile") ?? "default-reviewer").trim();
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(profileId)) {
    throw new Error(`Invalid browser profile ID "${profileId}": must be lowercase letters, digits, and hyphens.`);
  }
  const tunnelProfile = (getFlag("--tunnel-profile") ?? env.KONTROL_WEBUI_TUNNEL_PROFILE ?? "kontrol_supervisor_mcp").trim();
  const tunnelId = (getFlag("--tunnel-id") ?? env.KONTROL_WEBUI_TUNNEL_ID)?.trim() || undefined;
  const rotateSecret = args.includes("--rotate-secret");

  // Validate existing auth/config confidentiality before making any edits.
  const files = loadKontrolFiles(env);

  let secretGenerated = false;
  let webuiSecret = files.auth.webuiReviewerSecret;
  if (!webuiSecret || rotateSecret || webuiSecret.length < 32 || webuiSecret === files.auth.tunnelReviewerSecret) {
    do {
      webuiSecret = generateWebUiReviewerSecret();
    } while (webuiSecret === files.auth.tunnelReviewerSecret);
    secretGenerated = true;
  }

  const tunnelCommand = [
    "node",
    "@ARTIFACT/cli.js",
    "webui",
    "tunnel-run",
    "run",
    "--profile",
    tunnelProfile,
    "--harpoon.hosts-include-loopback=false",
    ...(tunnelId ? ["--control-plane.tunnel-id", tunnelId] : []),
  ];
  const webuiTunnelComponent: KontrolServiceComponent = {
    name: "webui-tunnel",
    kind: "tunnel",
    authority: "webui",
    command: tunnelCommand,
    required: false,
  };

  const updatedFiles = updateKontrolFilesAtomically({
    env,
    mutateConfig: (cfg) => {
      const existingComponents = (cfg.serviceComponents ?? []).filter((c) => c.name !== "webui-tunnel");
      return {
        ...cfg,
        webuiBrowserProfileId: profileId,
        supervisorDecisionMode: cfg.supervisorDecisionMode ?? "deterministic",
        serviceComponents: [...existingComponents, webuiTunnelComponent],
      };
    },
    mutateAuth: (auth) => ({
      ...auth,
      webuiReviewerSecret: webuiSecret,
    }),
  });

  const authChanged = secretGenerated;
  const configChanged = JSON.stringify(files.config) !== JSON.stringify(updatedFiles.config);
  const serviceDefinitionChanged = JSON.stringify(files.config.serviceComponents) !== JSON.stringify(updatedFiles.config.serviceComponents);
  const restartRequired = authChanged || configChanged;
  const serviceReinstallRequired = serviceDefinitionChanged;

  return {
    configPath: updatedFiles.configPath,
    authPath: updatedFiles.authPath,
    browserProfileId: profileId,
    supervisorDecisionMode: updatedFiles.config.supervisorDecisionMode ?? "deterministic",
    secretGenerated,
    configChanged,
    authChanged,
    serviceDefinitionChanged,
    restartRequired,
    serviceReinstallRequired,
    tunnelComponentName: webuiTunnelComponent.name,
    tunnelProfile,
    ...(tunnelId ? { tunnelId } : {}),
  };
}

export async function runWebUiEnable(
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    forceOffline?: boolean;
    /** Injected by the CLI: checks a durable, build-bound operational receipt.
     * Readiness alone never qualifies webui_guarded. */
    qualificationCurrent?: (args: {
      kind: "webui_round_trip";
      buildId: string;
      subjectFingerprint: string;
    }) => boolean;
    qualificationIdentity?: () => { buildId: string; subjectFingerprint: string } | undefined;
  },
): Promise<{
  configPath: string;
  supervisorDecisionMode: "webui_guarded";
  requiredTunnelComponent: string;
  qualified: boolean;
  warning?: string;
  signals?: Record<string, boolean>;
  failures?: string[];
}> {
  const files = loadKontrolFiles(env);
  if (!files.auth.webuiReviewerSecret || files.auth.webuiReviewerSecret.length < 32) {
    throw new Error("Cannot enable webui_guarded before running 'kontrol webui setup' (missing valid webuiReviewerSecret in auth.json).");
  }
  if (!files.config.webuiBrowserProfileId) {
    throw new Error("Cannot enable webui_guarded before running 'kontrol webui setup' (missing webuiBrowserProfileId in config.json).");
  }
  const components = files.config.serviceComponents ?? [];
  const webuiTunnel = components.find((c) => c.name === "webui-tunnel");
  if (!webuiTunnel || webuiTunnel.kind !== "tunnel" || webuiTunnel.authority !== "webui") {
    throw new Error(
      "Cannot enable webui_guarded: missing required 'webui-tunnel' component with kind='tunnel' and authority='webui'. Run 'kontrol webui setup' first.",
    );
  }

  let qualified = false;
  let signals: Record<string, boolean> | undefined;
  let failures: string[] | undefined;

  if (options?.forceOffline) {
    qualified = false;
  } else {
    const host = files.config.host ?? "127.0.0.1";
    const port = files.config.port ?? 7676;
    const localHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const readyzUrl = `http://${localHost}:${port}/internal/webui-readyz`;
    let response: Response;
    try {
      response = await fetch(readyzUrl, {
        headers: {
          "x-kontrol-webui-reviewer-token": files.auth.webuiReviewerSecret,
        },
        signal: AbortSignal.timeout(3000),
      });
    } catch (err) {
      throw new Error(
        `Cannot enable webui_guarded: Kontrol server is not running or unreachable at ${readyzUrl} (${err instanceof Error ? err.message : String(err)}).\nStart the Kontrol server first to verify live readiness, or pass --force-offline to explicitly bypass online qualification.`,
      );
    }

    let body: any;
    try {
      body = await response.json();
    } catch {
      throw new Error(
        `Cannot enable webui_guarded: invalid response from ${readyzUrl} (HTTP ${response.status}). Start the Kontrol server first to verify online readiness, or pass --force-offline to explicitly bypass.`,
      );
    }

    signals = body.signals;
    failures = body.failures;
    if (response.status !== 200 || body.ok !== true || body.ready !== true) {
      const reasons = Array.isArray(failures) && failures.length > 0
        ? failures.map((f: string) => `  - ${f}`).join("\n")
        : `  - HTTP ${response.status}: ${JSON.stringify(body)}`;
      throw new Error(
        `Cannot enable webui_guarded: WebUI readiness verification failed:\n${reasons}\nPass --force-offline to explicitly bypass online qualification.`,
      );
    }
    const identity = options?.qualificationIdentity?.() ?? (
      typeof body.buildId === "string" && typeof body.webuiSubjectFingerprint === "string"
        ? { buildId: body.buildId, subjectFingerprint: body.webuiSubjectFingerprint, toolSurfaceVersion: typeof body.toolSurfaceVersion === "string" ? body.toolSurfaceVersion : undefined }
        : undefined
    );
    const checkCurrent = options?.qualificationCurrent ?? ((args: {
      kind: "webui_round_trip";
      buildId: string;
      subjectFingerprint: string;
    }) => {
      const cfg = loadConfig(env);
      const db = openDatabase(cfg.stateDir);
      try {
        return Boolean(new RuntimeQualificationReceiptStore(db.db).current({
          kind: args.kind,
          buildId: args.buildId,
          subjectFingerprint: args.subjectFingerprint,
          toolSurfaceVersion: (identity as { toolSurfaceVersion?: string } | undefined)?.toolSurfaceVersion,
        }));
      } finally {
        db.close();
      }
    });
    const qualifiedByReceipt = Boolean(
      identity
      && checkCurrent({
        kind: "webui_round_trip",
        buildId: identity.buildId,
        subjectFingerprint: identity.subjectFingerprint,
      }),
    );
    if (!qualifiedByReceipt) {
      throw new Error(
        "Cannot enable webui_guarded: /internal/webui-readyz proves readiness, not a live reviewer round trip. "
        + "No current WebUI qualification receipt exists for this build/profile/auth/project/tool-surface generation. "
        + "Run 'kontrol webui qualify' first.",
      );
    }
    qualified = true;
  }

  const updatedFiles = updateKontrolFilesAtomically({
    env,
    mutateConfig: (cfg) => {
      const currentComponents = cfg.serviceComponents ?? [];
      const updatedComponents = currentComponents.map((c) =>
        c.name === "webui-tunnel" ? { ...c, required: true } : c,
      );
      return {
        ...cfg,
        supervisorDecisionMode: "webui_guarded",
        webuiGuardedQualified: qualified,
        serviceComponents: updatedComponents,
      };
    },
  });

  return {
    configPath: updatedFiles.configPath,
    supervisorDecisionMode: "webui_guarded",
    requiredTunnelComponent: webuiTunnel.name,
    qualified,
    ...(signals ? { signals } : {}),
    ...(failures ? { failures } : {}),
    ...(!qualified ? { warning: "Enabled in unqualified offline mode; run 'kontrol webui qualify' and then 'kontrol webui enable' while Kontrol is serving to establish operational qualification." } : {}),
  };
}

function readCliFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1]?.trim() || undefined;
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1).trim() || undefined : undefined;
}

function buildLoopbackProbeHeaders(
  files: ReturnType<typeof loadKontrolFiles>,
  env: NodeJS.ProcessEnv,
): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  const webuiSecret = files.auth.webuiReviewerSecret?.trim();
  if (webuiSecret && webuiSecret.length >= 32) {
    headers["x-kontrol-webui-reviewer-token"] = webuiSecret;
  }
  const ownerToken = env.KONTROL_OWNER_TOKEN?.trim() || files.auth.ownerToken?.trim();
  if (ownerToken) {
    headers.authorization = `Bearer ${ownerToken}`;
  }
  const diagSecret = env.KONTROL_DIAGNOSTICS_SECRET?.trim();
  if (diagSecret) {
    headers["x-kontrol-diagnostics"] = diagSecret;
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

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
  /** Compatibility alias for `serverReachable`. */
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

  // 1. Probe non-secret /healthz first so server reachability is independent of
  //    whether a local WebUI reviewer credential has been configured.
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
        // Recompute qualification live from the running server's current subject
        // and receipt store rather than trusting a potentially stale config boolean.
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
      // Leave serverReachable as observed from /healthz (or false if unreachable).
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

/**
 * Live `kontrol webui qualify` runner.
 *
 * Uses the running Kontrol server's own durable WebUI-turn broker
 * (ReviewerJobStore / DispatchOutbox / ReviewerBrowserController) — never a
 * second broker — to qualify the WebUI protocols for the configured or
 * requested provider and settlement mode:
 *   1. kontrol.webui-agent-message.v1
 *   2. kontrol.review-browser-prompt.v1
 *   3. kontrol.webui-supervisor-decision.v1
 *   (and optionally 4. kontrol.human-approval-notice.v1 via --include-approval-notice)
 *
 * Binds the resulting `webui_round_trip` receipt to the running server's exact
 * buildId, toolSurfaceVersion, provider, settlementMode, return-path identity,
 * browserProfileId, browserAuthRevision, webuiProjectBindingId,
 * webuiProjectBindingRevision, and managedContextSha256.
 */
export async function runWebUiQualify(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, unknown>> {
  const files = loadKontrolFiles(env);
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
  const requestedMode = readCliFlag(args, "--mode") as
    | "isolated_review"
    | "persistent_session_thread"
    | "persistent_project_thread"
    | "pinned_conversation"
    | undefined;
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
  const includeApprovalNotice = args.includes("--include-approval-notice");
  const progress = new QualificationProgressReporter({ json: args.includes("--json") });

  const probeHeaders = buildLoopbackProbeHeaders(files, env);
  if (settlementMode === "reviewer_only" && (!files.auth.webuiReviewerSecret || files.auth.webuiReviewerSecret.length < 32)) {
    throw new Error("Missing valid webuiReviewerSecret in ~/.kontrol/auth.json; run 'kontrol webui setup' first or pass --settlement-mode delivery_scoped_client.");
  }
  if (!probeHeaders) {
    throw new Error("Missing loopback readiness credential (webuiReviewerSecret, ownerToken, or diagnosticsSecret) in ~/.kontrol/auth.json.");
  }
  const reviewerSecret = env.KONTROL_ACP_REVIEWER_SECRET || files.auth.tunnelReviewerSecret;
  if (!reviewerSecret) {
    throw new Error("KONTROL_ACP_REVIEWER_SECRET (or acpReviewerSecret in ~/.kontrol/auth.json) is required to run 'kontrol webui qualify'.");
  }
  const host = files.config.host ?? "127.0.0.1";
  const port = files.config.port ?? 7676;
  const localHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const readyzParams = new URLSearchParams({ provider, settlementMode });
  if (requestedMode) readyzParams.set("mode", requestedMode);
  if (returnPathPrincipalId) readyzParams.set("principalId", returnPathPrincipalId);
  if (connectorIdentity) readyzParams.set("connectorIdentity", connectorIdentity);
  const readyzUrl = `http://${localHost}:${port}/internal/webui-readyz?${readyzParams.toString()}`;
  const mcpUrl = `http://${localHost}:${port}/mcp`;

  progress.emit("core_readiness", "started", `Checking /internal/webui-readyz for provider=${provider} settlementMode=${settlementMode}`, {
    provider,
    settlementMode,
    ...(returnPathPrincipalId ? { principalId: returnPathPrincipalId } : {}),
    ...(connectorIdentity ? { connectorIdentity } : {}),
  });
  const readyRes = await fetch(readyzUrl, {
    headers: probeHeaders,
    signal: AbortSignal.timeout(5_000),
  });
  const readyBody = await readyRes.json() as {
    ok?: boolean;
    ready?: boolean;
    provider?: string;
    mode?: string;
    settlementMode?: "reviewer_only" | "delivery_scoped_client";
    buildId?: string;
    toolSurfaceVersion?: string;
    webuiSubjectFingerprint?: string;
    webuiSubject?: WebUiSubjectMaterial;
    failures?: string[];
  };
  if (!readyRes.ok || readyBody.ready !== true) {
    progress.emit("core_readiness", "failed", `WebUI readiness failed: ${(readyBody.failures ?? [`HTTP ${readyRes.status}`]).join("; ")}`, {
      provider,
      settlementMode,
    });
    throw new Error(
      `Cannot run 'kontrol webui qualify': server WebUI transport is not ready for provider=${provider} settlementMode=${settlementMode}:\n${(readyBody.failures ?? [`HTTP ${readyRes.status}`]).map((f) => `  - ${f}`).join("\n")}`,
    );
  }
  if (!readyBody.buildId || !readyBody.toolSurfaceVersion || !readyBody.webuiSubject) {
    throw new Error("Running server /internal/webui-readyz did not return buildId, toolSurfaceVersion, and webuiSubject.");
  }
  const subject = readyBody.webuiSubject;
  progress.emit("return_path_identity", "ok", `Core ready (build=${readyBody.buildId}); return-path verified for settlementMode=${settlementMode}`, {
    provider,
    settlementMode,
    ...(returnPathPrincipalId ? { principalId: returnPathPrincipalId } : {}),
    ...(connectorIdentity ? { connectorIdentity } : {}),
  });

  const workspacePath = readCliFlag(args, "--workspace")
    ?? env.KONTROL_UAT_WORKSPACE
    ?? process.cwd();

  const client = new Client({ name: "kontrol-webui-qualify", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        "x-kontrol-reviewer-token": reviewerSecret,
        ...(env.KONTROL_TUNNEL_TOKEN ? { authorization: `Bearer ${env.KONTROL_TUNNEL_TOKEN}` } : {}),
      },
    },
  });
  await client.connect(transport);
  const protocolEvidence: Record<string, unknown> = {};
  try {
    progress.emit("workspace", "started", `Opening workspace ${workspacePath}`);
    const opened = await client.callTool({ name: "open_workspace", arguments: { path: workspacePath } });
    const workspaceId = (opened as { structuredContent?: { workspaceId?: string } }).structuredContent?.workspaceId;
    if (!workspaceId) throw new Error("open_workspace failed during webui qualify");
    progress.emit("workspace", "ok", "Workspace opened", { workspaceId });

    // Scope the WebUI qualification subject to the EXACT opened workspace,
    // provider, settlement mode, and return-path identity.
    const identityTool = await client.callTool({
      name: "get_runtime_qualification_identity",
      arguments: {
        workspaceId,
        provider,
        settlementMode,
        ...(returnPathPrincipalId ? { returnPathPrincipalId } : {}),
        ...(connectorIdentity ? { connectorIdentity } : {}),
      },
    });
    const liveIdentity = (identityTool as { structuredContent?: {
      buildId?: string;
      serverVersion?: string;
      toolSurfaceVersion?: string;
      webuiSubject?: WebUiSubjectMaterial;
      webuiSubjectFingerprint?: string;
    } }).structuredContent;
    const effectiveBuildId = liveIdentity?.buildId ?? readyBody.buildId;
    const effectiveServerVersion = liveIdentity?.serverVersion ?? "1.0.4";
    const effectiveToolSurfaceVersion = liveIdentity?.toolSurfaceVersion ?? readyBody.toolSurfaceVersion;
    const scopedSubject = liveIdentity?.webuiSubject ?? subject;
    const scopedSubjectFp = liveIdentity?.webuiSubjectFingerprint ?? deriveWebUiSubjectFingerprint(scopedSubject);

    progress.emit("browser_process", "started", `Inspecting reviewer browser health for profile=${scopedSubject.browserProfileId ?? "default"}`, {
      workspaceId,
      provider,
    });
    const routeCheck = await client.callTool({
      name: "inspect_reviewer_browser_health",
      arguments: { profileId: scopedSubject.browserProfileId },
    });
    const routeStatus = (routeCheck as { structuredContent?: Record<string, unknown> }).structuredContent;
    const browserOwnership = typeof routeStatus?.browserOwnership === "string" ? routeStatus.browserOwnership : "unknown";
    const browserProcess = typeof routeStatus?.browserProcess === "string" ? routeStatus.browserProcess : "unknown";
    const cdpConnection = typeof routeStatus?.cdpConnection === "string" ? routeStatus.cdpConnection : "unknown";
    const consentRequired = routeStatus?.consentRequired === true;
    const attachDiag = routeStatus?.attachDiagnostic as { code?: string; message?: string } | undefined;
    if (consentRequired) {
      progress.emit("browser_process", "blocked", `Chrome remote-debugging consent required: ${attachDiag?.message ?? "click Allow in Chrome and retry"}`, {
        workspaceId,
        provider,
      });
    } else {
      progress.emit("browser_process", cdpConnection === "connected" ? "ok" : "waiting", `Browser ownership=${browserOwnership} process=${browserProcess} cdp=${cdpConnection}`, {
        workspaceId,
        provider,
      });
    }
    if (!routeStatus || routeStatus.authState !== "authenticated") {
      const authState = String(routeStatus?.authState ?? "unknown");
      progress.emit("browser_auth", "blocked", `Browser profile ${scopedSubject.browserProfileId ?? "default"} authState=${authState} (expected authenticated)`, {
        workspaceId,
        provider,
      });
      throw new Error(
        `Browser profile ${scopedSubject.browserProfileId ?? "default"} is not authenticated for live WebUI qualification (authState=${authState}, cdp=${cdpConnection}${consentRequired ? ", consentRequired=true" : ""}).`
        + (authState === "manual_auth_required"
          ? " Verify your Chrome tab is signed into the provider and run complete_reviewer_browser_auth."
          : ""),
      );
    }
    progress.emit("browser_auth", "ok", `Browser profile ${scopedSubject.browserProfileId ?? "default"} authenticated`, {
      workspaceId,
      provider,
    });

    const protocolsToQualify: Array<
      | "kontrol.webui-agent-message.v1"
      | "kontrol.review-browser-prompt.v1"
      | "kontrol.webui-supervisor-decision.v1"
      | "kontrol.human-approval-notice.v1"
    > = [
      "kontrol.webui-agent-message.v1",
      "kontrol.review-browser-prompt.v1",
      "kontrol.webui-supervisor-decision.v1",
      ...(includeApprovalNotice ? ["kontrol.human-approval-notice.v1" as const] : []),
    ];

    const observedPrincipals = new Set<string>();
    const observedConnectors = new Set<string>();
    for (let idx = 0; idx < protocolsToQualify.length; idx += 1) {
      const protocol = protocolsToQualify[idx]!;
      progress.emit(
        "browser_delivery",
        "started",
        `Dispatching live protocol probe ${idx + 1}/${protocolsToQualify.length}: ${protocol} (waiting for browser delivery + authenticated MCP settlement)`,
        { workspaceId, provider, settlementMode },
      );
      const probe = await client.callTool({
        name: "qualify_webui_turn_protocol",
        arguments: {
          workspaceId,
          protocol,
          provider,
          settlementMode,
          ...(requestedMode ? { conversationMode: requestedMode } : {}),
          ...(returnPathPrincipalId ? { returnPathPrincipalId } : {}),
          ...(connectorIdentity ? { connectorIdentity } : {}),
          profileId: scopedSubject.browserProfileId,
          ...(scopedSubject.webuiProjectBindingId ? {
            projectBindingId: scopedSubject.webuiProjectBindingId,
            ...(scopedSubject.webuiProjectBindingRevision ? { projectBindingRevision: Number(scopedSubject.webuiProjectBindingRevision) } : {}),
          } : {}),
        },
      }).catch((err: unknown) => ({
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      }));
      const structured = (probe as { structuredContent?: Record<string, unknown>; isError?: boolean }).structuredContent;
      if ((probe as { isError?: boolean }).isError || structured?.settled !== true) {
        progress.emit("settlement", "failed", `Protocol probe ${protocol} did not settle: ${JSON.stringify(structured ?? probe).slice(0, 300)}`, {
          workspaceId,
          provider,
          settlementMode,
          ...(typeof structured?.deliveryId === "string" ? { deliveryId: structured.deliveryId } : {}),
        });
        throw new Error(
          `WebUI protocol qualification failed for ${protocol} (provider=${provider}, settlementMode=${settlementMode}): ${JSON.stringify(structured ?? probe)}. `
          + "Ensure the live authenticated native-CDP reviewer turn completes and settles.",
        );
      }
      const obsPrincipal = typeof structured.authenticatedSettlementPrincipalId === "string" ? structured.authenticatedSettlementPrincipalId.trim() : "";
      const obsConnector = typeof structured.authenticatedConnectorIdentity === "string" ? structured.authenticatedConnectorIdentity.trim() : "";
      if (!obsPrincipal || typeof structured.deliveryId !== "string" || typeof structured.settlementOutcomeId !== "string") {
        throw new Error(
          `WebUI protocol qualification for ${protocol} lacked observed settlement provenance (deliveryId, authenticatedSettlementPrincipalId, settlementOutcomeId).`,
        );
      }
      observedPrincipals.add(obsPrincipal);
      if (obsConnector) observedConnectors.add(obsConnector);
      protocolEvidence[protocol] = structured;
      progress.emit("settlement", "ok", `Protocol probe ${idx + 1}/${protocolsToQualify.length} settled: ${protocol}`, {
        workspaceId,
        provider,
        settlementMode,
        deliveryId: structured.deliveryId,
        settlementCommitId: structured.settlementOutcomeId,
        principalId: obsPrincipal,
        ...(obsConnector ? { connectorIdentity: obsConnector } : {}),
      });
    }

    if (observedPrincipals.size !== 1) {
      throw new Error(
        `WebUI qualification settled across multiple principals (${[...observedPrincipals].join(", ")}); refusing to certify a mixed-identity receipt.`,
      );
    }
    const verifiedObservedPrincipal = [...observedPrincipals][0]!;
    const verifiedObservedConnector = observedConnectors.size === 1 ? [...observedConnectors][0]! : undefined;
    if (returnPathPrincipalId && verifiedObservedPrincipal !== returnPathPrincipalId) {
      throw new Error(
        `WebUI qualification observed settlement principal "${verifiedObservedPrincipal}" does not match requested "${returnPathPrincipalId}".`,
      );
    }
    if (connectorIdentity && verifiedObservedConnector && verifiedObservedConnector !== connectorIdentity) {
      throw new Error(
        `WebUI qualification observed connector "${verifiedObservedConnector}" does not match requested "${connectorIdentity}".`,
      );
    }

    // Revalidate the complete runtime qualification subject AFTER all protocols
    // completed so we NEVER certify a mixed-generation sequence (e.g. build,
    // auth revision, project binding revision, or managed context changed mid-run).
    const identityAfterTool = await client.callTool({
      name: "get_runtime_qualification_identity",
      arguments: {
        workspaceId,
        provider,
        settlementMode,
        ...(settlementMode === "delivery_scoped_client" ? {
          returnPathPrincipalId: returnPathPrincipalId ?? verifiedObservedPrincipal,
          ...(connectorIdentity ?? verifiedObservedConnector ? { connectorIdentity: connectorIdentity ?? verifiedObservedConnector } : {}),
        } : {}),
      },
    });
    const postIdentity = (identityAfterTool as { structuredContent?: {
      buildId?: string;
      serverVersion?: string;
      toolSurfaceVersion?: string;
      webuiSubject?: WebUiSubjectMaterial;
      webuiSubjectFingerprint?: string;
    } }).structuredContent;
    if (!postIdentity?.buildId || !postIdentity.toolSurfaceVersion || !postIdentity.webuiSubject) {
      throw new Error("Post-qualification runtime identity revalidation failed; refusing to record receipt.");
    }
    if (
      postIdentity.buildId !== effectiveBuildId
      || postIdentity.toolSurfaceVersion !== effectiveToolSurfaceVersion
      || postIdentity.webuiSubject.browserAuthRevision !== scopedSubject.browserAuthRevision
      || postIdentity.webuiSubject.webuiProjectBindingId !== scopedSubject.webuiProjectBindingId
      || postIdentity.webuiSubject.webuiProjectBindingRevision !== scopedSubject.webuiProjectBindingRevision
      || postIdentity.webuiSubject.managedContextSha256 !== scopedSubject.managedContextSha256
    ) {
      throw new Error(
        "Runtime qualification subject drifted during the qualification sequence (build, auth revision, project binding revision, or managed context changed); refusing to certify a mixed-generation receipt.",
      );
    }
    const finalSubject = postIdentity.webuiSubject;
    const finalSubjectFp = postIdentity.webuiSubjectFingerprint ?? deriveWebUiSubjectFingerprint(finalSubject);

    const cfg = loadConfig(env);
    const db = openDatabase(cfg.stateDir);
    try {
      const store = new RuntimeQualificationReceiptStore(db.db);
      const receipt = store.record({
        kind: "webui_round_trip",
        buildId: effectiveBuildId,
        serverVersion: effectiveServerVersion,
        toolSurfaceVersion: effectiveToolSurfaceVersion,
        subjectFingerprint: finalSubjectFp,
        status: "passed",
        workspaceSessionId: workspaceId,
        browserProfileId: finalSubject.browserProfileId,
        browserAuthRevision: finalSubject.browserAuthRevision,
        webuiProjectBindingId: finalSubject.webuiProjectBindingId,
        webuiProjectBindingRevision: finalSubject.webuiProjectBindingRevision,
        evidence: {
          provider,
          settlementMode,
          ...(requestedMode ? { conversationMode: requestedMode } : {}),
          authenticatedSettlementPrincipalId: verifiedObservedPrincipal,
          ...(verifiedObservedConnector ? { authenticatedConnectorIdentity: verifiedObservedConnector } : {}),
          protocols: protocolEvidence,
          managedContextSha256: finalSubject.managedContextSha256,
          authenticatedSettlement: true,
        },
      });
      progress.emit("completed", "ok", `Recorded webui_round_trip qualification receipt ${receipt.id}`, {
        workspaceId,
        provider,
        settlementMode,
        principalId: verifiedObservedPrincipal,
        ...(verifiedObservedConnector ? { connectorIdentity: verifiedObservedConnector } : {}),
      });
      return {
        qualified: true,
        provider,
        settlementMode,
        authenticatedSettlementPrincipalId: verifiedObservedPrincipal,
        ...(verifiedObservedConnector ? { authenticatedConnectorIdentity: verifiedObservedConnector } : {}),
        receiptId: receipt.id,
        buildId: receipt.buildId,
        subjectFingerprint: receipt.subjectFingerprint,
        protocols: Object.keys(protocolEvidence),
      };
    } finally {
      db.close();
    }
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function runWebUiCatalogCheck(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<CatalogCompatibilityReport> {
  const files = loadKontrolFiles(env);
  const role = (readCliFlag(args, "--role") ?? "reviewer").trim().toLowerCase();
  const host = files.config.host ?? "127.0.0.1";
  const port = files.config.port ?? 7676;
  const localHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const localMcpUrl = `http://${localHost}:${port}/mcp`;
  const explicitUrl = readCliFlag(args, "--url")?.trim();
  const mcpUrl = explicitUrl || localMcpUrl;
  const isLocalDirect = (() => {
    try {
      const target = new URL(mcpUrl);
      const local = new URL(localMcpUrl);
      return target.origin === local.origin && target.pathname === local.pathname;
    } catch {
      return !explicitUrl;
    }
  })();
  const ingress = isLocalDirect ? "local_loopback" : "configured_external_connector";

  const headers: Record<string, string> = {};
  if (role === "webui") {
    const secret = files.auth.webuiReviewerSecret?.trim();
    if (!secret) throw new Error("Missing webuiReviewerSecret in ~/.kontrol/auth.json for --role webui.");
    headers["x-kontrol-webui-reviewer-token"] = secret;
  } else if (role === "client") {
    const explicitConnectorToken = readCliFlag(args, "--connector-token")?.trim()
      || env.KONTROL_CONNECTOR_TOKEN?.trim()
      || files.auth.clientConnectors?.[0]?.secret?.trim();
    if (explicitConnectorToken && isLocalDirect) {
      headers["x-kontrol-connector-token"] = explicitConnectorToken;
    } else if (isLocalDirect) {
      const ownerToken = env.KONTROL_OWNER_TOKEN?.trim() || files.auth.ownerToken?.trim();
      if (ownerToken) headers.authorization = `Bearer ${ownerToken}`;
    } else if (readCliFlag(args, "--connector-token")?.trim()) {
      headers["x-kontrol-connector-token"] = readCliFlag(args, "--connector-token")!.trim();
    }
  } else if (role === "tunnel-reviewer" || role === "tunnel_reviewer") {
    const reviewerSecret = env.KONTROL_TUNNEL_REVIEWER_SECRET || env.KONTROL_ACP_REVIEWER_SECRET || files.auth.tunnelReviewerSecret;
    if (!reviewerSecret) throw new Error("Missing KONTROL_TUNNEL_REVIEWER_SECRET / KONTROL_ACP_REVIEWER_SECRET for --role tunnel-reviewer.");
    headers["x-kontrol-tunnel-reviewer"] = reviewerSecret;
  } else {
    const reviewerSecret = env.KONTROL_ACP_REVIEWER_SECRET || files.auth.tunnelReviewerSecret;
    if (!reviewerSecret) throw new Error("Missing tunnelReviewerSecret / KONTROL_ACP_REVIEWER_SECRET for --role reviewer.");
    headers["x-kontrol-reviewer-token"] = reviewerSecret;
  }

  const beforeMs = Date.now() - 1000;
  const client = new Client({ name: "kontrol-webui-catalog-check", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers } });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    const listedTools = (listed.tools ?? []) as Array<{ name: string; inputSchema?: Record<string, unknown>; outputSchema?: Record<string, unknown> }>;
    const activeGen = resolveActiveGeneration({ stateDir: env.KONTROL_STATE_DIR?.trim() || undefined, env });

    // Query existing server-side /internal/webui-readyz discovery diagnostics to
    // obtain positively observed server-side connection identity (NEVER fabricate
    // observedAuthenticatedRole from CLI --role assumptions).
    let observed: {
      authenticatedRole?: string;
      authenticationSource?: string;
      authenticatedPrincipalId?: string;
      connectorIdentity?: string;
      webuiProvider?: string;
    } | undefined;
    const probeHeaders = buildLoopbackProbeHeaders(files, env);
    if (probeHeaders) {
      try {
        const readyzRes = await fetch(`http://${localHost}:${port}/internal/webui-readyz`, {
          headers: probeHeaders,
          signal: AbortSignal.timeout(2000),
        });
        if (readyzRes.status !== 401 && readyzRes.status !== 403) {
          const json = await readyzRes.json() as {
            recentDiscoveryDiagnostics?: Array<{
              observedAt?: string;
              authenticationSource?: string;
              authenticatedRole?: string;
              authenticatedPrincipalId?: string;
              connectorIdentity?: string;
              webuiProvider?: string;
              catalogSha256?: string;
            }>;
          };
          const diagnostics = Array.isArray(json.recentDiscoveryDiagnostics) ? json.recentDiscoveryDiagnostics : [];
          const candidateReport = evaluateCatalogCompatibility({
            buildId: activeGen?.buildId ?? env.KONTROL_CLI_RESOLVED_BUILD_ID ?? "unknown",
            toolSurfaceVersion: readMcpToolSurface().version,
            requestedRole: role,
            ingress,
            targetUrl: mcpUrl,
            tools: listedTools,
          });
          // Match the newest server-side discovery observation at or after this probe.
          for (let i = diagnostics.length - 1; i >= 0; i--) {
            const entry = diagnostics[i];
            if (!entry) continue;
            const entryMs = entry.observedAt ? Date.parse(entry.observedAt) : 0;
            if (entryMs < beforeMs) continue;
            // On direct loopback, require exact catalogSha256 match; on external
            // aggregating gateways (like AgentGateway which prefixes/merges tools),
            // match the newest recent Kontrol-side discovery observation.
            if (isLocalDirect && candidateReport.catalogSha256 && entry.catalogSha256 !== candidateReport.catalogSha256) {
              continue;
            }
            observed = {
              authenticatedRole: entry.authenticatedRole,
              authenticationSource: entry.authenticationSource,
              authenticatedPrincipalId: entry.authenticatedPrincipalId,
              connectorIdentity: entry.connectorIdentity,
              webuiProvider: entry.webuiProvider,
            };
            break;
          }
        }
      } catch {
        // Leave observed fields undefined when server-side identity cannot be positively observed.
      }
    }

    const toolNamePrefix = readCliFlag(args, "--tool-prefix")?.trim() || undefined;
    return evaluateCatalogCompatibility({
      buildId: activeGen?.buildId ?? env.KONTROL_CLI_RESOLVED_BUILD_ID ?? "unknown",
      toolSurfaceVersion: readMcpToolSurface().version,
      requestedRole: role,
      observedAuthenticatedRole: observed?.authenticatedRole,
      observedAuthSource: observed?.authenticationSource,
      observedPrincipalId: observed?.authenticatedPrincipalId,
      observedConnectorIdentity: observed?.connectorIdentity,
      observedProvider: observed?.webuiProvider,
      ingress,
      targetUrl: mcpUrl,
      ...(toolNamePrefix ? { toolNamePrefix } : {}),
      tools: listedTools,
    });
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function runWebUiCommand(args: string[]): Promise<void> {
  const sub = args[0] ?? "setup";
  if (sub === "tunnel-run") {
    const exitCode = await runWebUiTunnelRunner(args.slice(1));
    process.exitCode = exitCode;
    return;
  }
  if (sub === "catalog-check") {
    const report = await runWebUiCatalogCheck(args.slice(1), process.env);
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (sub === "qualify") {
    const result = await runWebUiQualify(args.slice(1), process.env);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (sub === "status") {
    const status = await runWebUiStatus(process.env, args.slice(1));
    if (args.includes("--json")) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log("WebUI Supervision Status:");
      console.log(`  Active build:              ${status.activeBuildId ?? "unknown"}${status.activeGenerationSource ? ` (${status.activeGenerationSource})` : ""}`);
      console.log(`  Provider / mode:           ${status.provider}${status.mode ? ` (${status.mode})` : ""} | settlement=${status.settlementMode}`);
      if (status.returnPathPrincipalId || status.connectorIdentity) {
        console.log(`  Return-path identity:      principal=${status.returnPathPrincipalId ?? "any"} connector=${status.connectorIdentity ?? "any"}`);
      }
      console.log(`  Server:                    ${status.serverReachable ? "online" : "offline"}`);
      console.log(`  WebUI reviewer credential: ${status.secretConfigured ? (status.webuiProbeAuthorized ? "configured (authorized)" : "configured (unauthorized)") : (status.webuiProbeAuthorized ? "owner/diagnostics probe authorized" : "not configured")}`);
      console.log(`  Browser profile:           ${status.browserProfileId}`);
      console.log(`  Decision mode:             ${status.decisionMode}`);
      console.log(`  Tunnel component:          configured=${status.tunnelComponentConfigured} required=${status.tunnelComponentRequired}`);
      console.log(`  Ready to qualify:          ${status.readyToQualify ? "yes" : "no"}`);
      console.log(`  Qualified for production:  ${status.qualifiedForProduction ? "yes" : "no"} (receipt=${status.qualified ? "present" : "missing"})`);
      if (status.readinessLayers) {
        const l = status.readinessLayers;
        console.log(`  Readiness layers:          browser=${l.browserTransportReady} auth=${l.providerAuthReady} project=${l.projectPolicyReady} returnPathAuth=${l.returnPathAuthenticated} catalogDiscovered=${l.catalogDiscovered} catalogCompatible=${l.catalogCompatible} qualified=${l.protocolRoundTripQualified} workers=${l.workerDispatchReady}`);
      }
      if (status.readyz) {
        console.log(`  Readiness probe:           ${status.readyz.ready ? "READY" : "NOT READY"}`);
        if (status.readyz.toolSurfaceAssurance) {
          console.log(`  Tool surface assurance:    ${status.readyz.toolSurfaceAssurance}`);
        }
        if (status.readyz.failures && status.readyz.failures.length > 0) {
          console.log(`  Failures:\n${status.readyz.failures.map((f) => `    - ${f}`).join("\n")}`);
        }
      }
    }
    return;
  }
  if (sub === "enable") {
    const forceOffline = args.includes("--force-offline");
    const res = await runWebUiEnable(process.env, { forceOffline });
    if (args.includes("--json")) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Enabled WebUI-guarded supervision in ${res.configPath} (webui-tunnel marked required=true, qualified=${res.qualified}). Restart Kontrol service to apply.`);
    if (res.warning) {
      console.warn(`WARNING: ${res.warning}`);
    }
    return;
  }
  if (sub !== "setup") {
    console.error(`Unknown webui subcommand "${sub}". Usage: kontrol webui setup [--profile <id>] [--tunnel-profile <name>] [--tunnel-id <id>] [--rotate-secret] [--json] | kontrol webui qualify [--workspace <path>] | kontrol webui enable [--force-offline] [--json] | kontrol webui status [--json] | kontrol webui tunnel-run <tunnel-client-args...>`);
    process.exitCode = 2;
    return;
  }
  const result = runWebUiSetup(args.slice(1));
  if (args.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Staged WebUI supervision configuration (no offline DB mutation performed):`);
  console.log(`  config:            ${result.configPath}`);
  console.log(`  auth (0600):       ${result.authPath} (${result.secretGenerated ? "generated new webuiReviewerSecret" : "kept existing webuiReviewerSecret"})`);
  console.log(`  browser profile:   ${result.browserProfileId}`);
  console.log(`  decision mode:     ${result.supervisorDecisionMode}`);
  console.log(`  tunnel component:  kontrol-${result.tunnelComponentName}.service (authority=webui, profile=${result.tunnelProfile})`);
  if (result.restartRequired) {
    console.log(`  NOTE:              Restart Kontrol service so the running core loads the new webuiReviewerSecret.`);
  }
  console.log(`\nNext steps:`);
  console.log(`  1. Promote/restart the Kontrol candidate with 'kontrol service install' / 'kontrol service restart'.`);
  console.log(`  2. Create/authenticate profile "${result.browserProfileId}" through the running control plane (begin_reviewer_browser_auth / complete_reviewer_browser_auth).`);
  console.log(`  3. Register the dedicated ChatGPT app ("Kontrol Supervisor") against kontrol-webui-tunnel.service.`);
  console.log(`  4. Run 'kontrol webui enable' once qualified to switch default mode to webui_guarded.`);
}
