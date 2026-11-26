/**
 * Shared helpers, staged `kontrol webui setup`, `kontrol webui enable`,
 * and least-privilege `kontrol webui tunnel-run`.
 */
import { spawn } from "node:child_process";
import { loadConfig } from "../../config.js";
import { openDatabase } from "../../db/client.js";
import { RuntimeQualificationReceiptStore } from "../../qualification/runtime-receipts.js";
import {
  generateWebUiReviewerSecret,
  loadKontrolFiles,
  updateKontrolFilesAtomically,
  type KontrolServiceComponent,
} from "../../user-config.js";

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
  "CONTROL_PLANE_API_KEY",
  "CONTROL_PLANE_ORGANIZATION_ID",
] as const;

export function readCliFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1]?.trim() || undefined;
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1).trim() || undefined : undefined;
}

export function buildLoopbackProbeHeaders(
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
  const profileId = (readCliFlag(args, "--profile") ?? "default-reviewer").trim();
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(profileId)) {
    throw new Error(`Invalid browser profile ID "${profileId}": must be lowercase letters, digits, and hyphens.`);
  }
  const tunnelProfile = (readCliFlag(args, "--tunnel-profile") ?? env.KONTROL_WEBUI_TUNNEL_PROFILE ?? "kontrol_supervisor_mcp").trim();
  const tunnelId = (readCliFlag(args, "--tunnel-id") ?? env.KONTROL_WEBUI_TUNNEL_ID)?.trim() || undefined;
  const rotateSecret = args.includes("--rotate-secret");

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
