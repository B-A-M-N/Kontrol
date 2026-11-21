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
  restartRequired: boolean;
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
  const enableNow = args.includes("--enable");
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

  const nextDecisionMode: "deterministic" | "webui_guarded" = enableNow
    ? "webui_guarded"
    : (files.config.supervisorDecisionMode ?? "deterministic");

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
    required: enableNow,
  };
  const existingComponents = (files.config.serviceComponents ?? []).filter((c) => c.name !== "webui-tunnel");
  const nextConfig = {
    ...files.config,
    webuiBrowserProfileId: profileId,
    supervisorDecisionMode: nextDecisionMode,
    serviceComponents: [...existingComponents, webuiTunnelComponent],
  };

  // All preconditions validated: commit auth.json (0600) then config.json atomically.
  const authPath = writeKontrolAuth({
    ...files.auth,
    webuiReviewerSecret: webuiSecret,
  }, env);
  const configPath = writeKontrolConfig(nextConfig, env);

  return {
    configPath,
    authPath,
    browserProfileId: profileId,
    supervisorDecisionMode: nextDecisionMode,
    secretGenerated,
    restartRequired: secretGenerated,
    tunnelComponentName: webuiTunnelComponent.name,
    tunnelProfile,
    ...(tunnelId ? { tunnelId } : {}),
  };
}

export function runWebUiEnable(
  env: NodeJS.ProcessEnv = process.env,
  options?: { forceOffline?: boolean; onlineVerified?: boolean },
): { configPath: string; supervisorDecisionMode: "webui_guarded"; requiredTunnelComponent: string } {
  if (options?.onlineVerified !== true && options?.forceOffline !== true) {
    throw new Error(
      "Cannot enable webui_guarded without online qualification preflight; pass --force-offline to explicitly acknowledge skipping online preflight.",
    );
  }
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
  const updatedComponents = components.map((c) =>
    c.name === "webui-tunnel" ? { ...c, required: true } : c,
  );
  const configPath = writeKontrolConfig({
    ...files.config,
    supervisorDecisionMode: "webui_guarded",
    serviceComponents: updatedComponents,
  }, env);
  return {
    configPath,
    supervisorDecisionMode: "webui_guarded",
    requiredTunnelComponent: webuiTunnel.name,
  };
}

export async function runWebUiCommand(args: string[]): Promise<void> {
  const sub = args[0] ?? "setup";
  if (sub === "tunnel-run") {
    const exitCode = await runWebUiTunnelRunner(args.slice(1));
    process.exitCode = exitCode;
    return;
  }
  if (sub === "enable") {
    const forceOffline = args.includes("--force-offline");
    const res = runWebUiEnable(process.env, { forceOffline });
    if (args.includes("--json")) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Enabled WebUI-guarded supervision in ${res.configPath} (webui-tunnel marked required=true). Restart Kontrol service to apply.`);
    return;
  }
  if (sub !== "setup") {
    console.error(`Unknown webui subcommand "${sub}". Usage: kontrol webui setup [--profile <id>] [--tunnel-profile <name>] [--tunnel-id <id>] [--rotate-secret] [--enable] [--json] | kontrol webui enable [--force-offline] [--json] | kontrol webui tunnel-run <tunnel-client-args...>`);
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
