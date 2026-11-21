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
import {
  generateWebUiReviewerSecret,
  loadKontrolFiles,
  updateKontrolFilesAtomically,
  writeKontrolAuth,
  writeKontrolConfig,
  type KontrolServiceComponent,
} from "../user-config.js";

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
  options?: { forceOffline?: boolean },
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
    ...(!qualified ? { warning: "Enabled in unqualified offline mode; run 'kontrol webui enable' while Kontrol is serving to verify online qualification." } : {}),
  };
}

export async function runWebUiStatus(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  decisionMode: "deterministic" | "webui_guarded";
  qualified: boolean;
  browserProfileId: string;
  secretConfigured: boolean;
  tunnelComponentConfigured: boolean;
  tunnelComponentRequired: boolean;
  serverOnline: boolean;
  readyz?: { ready: boolean; signals?: Record<string, boolean>; failures?: string[] };
}> {
  const files = loadKontrolFiles(env);
  const decisionMode = files.config.supervisorDecisionMode ?? "deterministic";
  const qualified = files.config.webuiGuardedQualified === true;
  const browserProfileId = files.config.webuiBrowserProfileId ?? "none";
  const secretConfigured = Boolean(files.auth.webuiReviewerSecret && files.auth.webuiReviewerSecret.length >= 32);
  const webuiTunnel = (files.config.serviceComponents ?? []).find((c) => c.name === "webui-tunnel");

  const host = files.config.host ?? "127.0.0.1";
  const port = files.config.port ?? 7676;
  const localHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const readyzUrl = `http://${localHost}:${port}/internal/webui-readyz`;

  let serverOnline = false;
  let readyz: { ready: boolean; signals?: Record<string, boolean>; failures?: string[] } | undefined;
  if (secretConfigured) {
    try {
      const res = await fetch(readyzUrl, {
        headers: { "x-kontrol-webui-reviewer-token": files.auth.webuiReviewerSecret! },
        signal: AbortSignal.timeout(1500),
      });
      serverOnline = true;
      const json = await res.json() as any;
      readyz = {
        ready: json.ready === true,
        signals: json.signals,
        failures: json.failures,
      };
    } catch {
      serverOnline = false;
    }
  }

  return {
    decisionMode,
    qualified,
    browserProfileId,
    secretConfigured,
    tunnelComponentConfigured: Boolean(webuiTunnel),
    tunnelComponentRequired: Boolean(webuiTunnel?.required),
    serverOnline,
    ...(readyz ? { readyz } : {}),
  };
}

export async function runWebUiCommand(args: string[]): Promise<void> {
  const sub = args[0] ?? "setup";
  if (sub === "tunnel-run") {
    const exitCode = await runWebUiTunnelRunner(args.slice(1));
    process.exitCode = exitCode;
    return;
  }
  if (sub === "status") {
    const status = await runWebUiStatus(process.env);
    if (args.includes("--json")) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log("WebUI Supervision Status:");
      console.log(`  Decision mode:     ${status.decisionMode} (qualified=${status.qualified})`);
      console.log(`  Browser profile:   ${status.browserProfileId}`);
      console.log(`  Secret configured: ${status.secretConfigured}`);
      console.log(`  Tunnel component:  configured=${status.tunnelComponentConfigured} required=${status.tunnelComponentRequired}`);
      console.log(`  Server online:     ${status.serverOnline}`);
      if (status.readyz) {
        console.log(`  Readiness probe:   ${status.readyz.ready ? "READY" : "NOT READY"}`);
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
    console.error(`Unknown webui subcommand "${sub}". Usage: kontrol webui setup [--profile <id>] [--tunnel-profile <name>] [--tunnel-id <id>] [--rotate-secret] [--json] | kontrol webui enable [--force-offline] [--json] | kontrol webui status [--json] | kontrol webui tunnel-run <tunnel-client-args...>`);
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
