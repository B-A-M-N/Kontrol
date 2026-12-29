import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHomePath, homeDirForEnv } from "./roots.js";

export { homeDirForEnv };

/** P1.9: an auxiliary production component managed beside the core unit.
 * `adapter` components wrap a local ACP adapter entrypoint; `tunnel` runs the
 * Secure MCP Tunnel client. Command argv entries equal "@ARTIFACT" are
 * substituted with the installed immutable release path at install time. */
export interface KontrolServiceComponent {
  name: string;
  kind: "adapter" | "tunnel";
  /** For tunnel components: "human" (default, X-Kontrol-Tunnel-Reviewer) or "webui" (narrow X-Kontrol-WebUI-Reviewer-Token). */
  authority?: "human" | "webui";
  command: string[];
  port?: number;
  required?: boolean;
  /** Non-secret static environment overrides rendered as systemd Environment= lines. */
  env?: Record<string, string>;
}

export interface WebUiProviderReturnPathConfig {
  authenticatedPrincipalId?: string;
  connectorIdentity?: string;
}

export interface KontrolUserConfig {
  host?: string;
  port?: number;
  allowedRoots?: string[];
  publicBaseUrl?: string | null;
  allowedHosts?: string[];
  /** Auth/transport mode chosen by `kontrol init`: "oauth" (default) for
   * public/reverse-proxy deployments, "tunnel" for the OpenAI Secure MCP
   * Tunnel. The environment variable KONTROL_AUTH_MODE overrides this. */
  authMode?: "oauth" | "tunnel";
  stateDir?: string;
  worktreeRoot?: string;
  goalsEnabled?: boolean;
  agentDir?: string;
  acpKnownAgents?: Array<{ name: string; url: string; description?: string }>;
  /** Default reviewer Chrome profile ID for WebUI-guarded supervision (P0). */
  webuiBrowserProfileId?: string;
  /** Default settlement mode for native_cdp WebUI supervision routes ("reviewer_only" | "delivery_scoped_client"). */
  webuiSettlementMode?: "reviewer_only" | "delivery_scoped_client";
  /** Default WebUI provider ("chatgpt" | "gemini"). */
  webuiProvider?: string;
  /** Expected authenticated principal ID for configured delivery_scoped_client return path. */
  webuiReturnPathPrincipalId?: string;
  /** Expected connector identity for configured delivery_scoped_client return path. */
  webuiConnectorIdentity?: string;
  /** Optional provider-specific return-path overrides (e.g. chatgpt vs gemini). */
  webuiReturnPaths?: Record<string, WebUiProviderReturnPathConfig>;
  /** Optional user-data-dir of an already-running official Chrome with loopback DevToolsActivePort (attach-only, never closes Chrome). */
  reviewBrowserAttachUserDataDir?: string;
  /** Default supervisor decision mode ("deterministic" | "webui_guarded"). */
  supervisorDecisionMode?: "deterministic" | "webui_guarded";
  /** True when webui_guarded was qualified via live online verification (P0 #1). */
  webuiGuardedQualified?: boolean;
  /** Explicit deployment operational capabilities required for qualification (Section 12). */
  requiredCapabilities?: string[];
  /** P1.9: auxiliary production components installed as their own systemd
   * user units beside kontrol-core.service (plus kontrol.target). Empty or
   * omitted keeps the documented core-only production scope. */
  serviceComponents?: KontrolServiceComponent[];
}

export interface KontrolClientConnectorCredential {
  /** Stable authenticated principal ID assigned to this tunnel/gateway connector (e.g. "connector:agentgateway"). */
  principalId: string;
  /** Canonical connector identity bound into settlement provenance and return-path checks. */
  connectorIdentity: string;
  /** Secret presented via X-Kontrol-Connector-Token or Authorization: Bearer (when not in OAuth mode). Must be >= 32 chars. */
  secret: string;
  /** Optional provider affinity ("chatgpt", "gemini") or "*" / omitted for provider-neutral gateways. */
  provider?: string;
}

export interface KontrolAuthConfig {
  ownerToken?: string;
  /** Tunnel-mode reviewer assertion secret (0600 auth.json), injected by the
   * managed tunnel as X-Kontrol-Tunnel-Reviewer. KONTROL_TUNNEL_REVIEWER_SECRET
   * or KONTROL_ACP_REVIEWER_SECRET in the environment take precedence. */
  tunnelReviewerSecret?: string;
  /** Narrow automated WebUI reviewer secret (0600 auth.json), injected ONLY by
   * `kontrol tunnel run --authority webui` as X-Kontrol-WebUI-Reviewer-Token.
   * Must be >=32 chars and distinct from tunnelReviewerSecret. */
  webuiReviewerSecret?: string;
  /** Tunnel-service-agnostic authenticated client connectors (Tailscale, Ocliv,
   * Cloudflare Tunnel, Caddy, AgentGateway, etc.). Grants strictly `client` role
   * (never promoted to reviewer) so delivery-scoped settlement and catalog
   * discovery work identically behind any tunnel/proxy service. */
  clientConnectors?: KontrolClientConnectorCredential[];
}

export interface KontrolFiles {
  dir: string;
  configPath: string;
  authPath: string;
  configExists: boolean;
  authExists: boolean;
  config: KontrolUserConfig;
  auth: KontrolAuthConfig;
}

export function kontrolConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.KONTROL_CONFIG_DIR) return resolve(expandHomePath(env.KONTROL_CONFIG_DIR, env));
  return resolve(expandHomePath(join(homeDirForEnv(env), ".kontrol"), env));
}

export function kontrolConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(kontrolConfigDir(env), "config.json");
}

export function kontrolAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(kontrolConfigDir(env), "auth.json");
}

export function kontrolSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(kontrolConfigDir(env), "skills");
}

export function kontrolBundledSkillsDir(): string {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const adjacentSkill = join(moduleDirectory, "skills", "local-agent-delegation", "SKILL.md");
  return existsSync(adjacentSkill)
    ? join(moduleDirectory, "skills")
    : join(moduleDirectory, "..", "skills");
}

/**
 * Item #8: Enforce auth.json confidentiality on READ (not only on write).
 * Must be a regular file (never a symlink), owned by current UID where
 * supported, with no group/other permission bits (mode 0600 or 0400).
 */
export function assertPrivateAuthFile(filePath: string): void {
  const stat = lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Refusing to read ${filePath}: auth file must be a regular file, not a symlink.`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`Refusing to read ${filePath}: auth file is not owned by the current user.`);
  }
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error(`Refusing to read ${filePath}: auth file permissions (${(stat.mode & 0o777).toString(8)}) are too permissive; chmod 0600 required.`);
  }
}

export function loadKontrolFiles(env: NodeJS.ProcessEnv = process.env): KontrolFiles {
  const dir = kontrolConfigDir(env);
  const configPath = join(dir, "config.json");
  const authPath = join(dir, "auth.json");
  const configExists = existsSync(configPath);
  const authExists = existsSync(authPath);
  if (authExists) {
    assertPrivateAuthFile(authPath);
  }

  return {
    dir,
    configPath,
    authPath,
    configExists,
    authExists,
    config: configExists ? readJsonFile<KontrolUserConfig>(configPath) : {},
    auth: authExists ? readJsonFile<KontrolAuthConfig>(authPath) : {},
  };
}

export function writeKontrolConfig(
  config: KontrolUserConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const filePath = kontrolConfigPath(env);
  ensureConfigDirectory(kontrolConfigDir(env));
  writeJsonFile(filePath, config, 0o600);
  return filePath;
}

export function writeKontrolAuth(
  auth: KontrolAuthConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const filePath = kontrolAuthPath(env);
  ensureConfigDirectory(kontrolConfigDir(env));
  writeJsonFile(filePath, auth, 0o600);
  return filePath;
}

export function generateOwnerToken(): string {
  return randomBytes(32).toString("base64url");
}

export function generateWebUiReviewerSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function ensureKontrolDefaultSkills(env: NodeJS.ProcessEnv = process.env): string[] {
  const targetPath = join(kontrolSkillsDir(env), "local-agent-delegation", "SKILL.md");
  if (existsSync(targetPath)) return [];

  const sourcePath = join(kontrolBundledSkillsDir(), "local-agent-delegation", "SKILL.md");
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, readFileSync(sourcePath, "utf8"), { mode: 0o644 });
  return [targetPath];
}

function readJsonFile<T>(filePath: string): T {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read ${filePath}: ${reason}`);
  }
}

function writeJsonFile(filePath: string, value: unknown, mode: number): void {
  const directory = dirname(filePath);
  const temporaryPath = join(directory, `.${basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  const contents = JSON.stringify(value, null, 2) + "\n";
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporaryPath, "wx", mode);
    writeFileSync(descriptor, contents, { encoding: "utf8" });
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    chmodSync(temporaryPath, mode);
    renameSync(temporaryPath, filePath);
    // The mode passed to open/write does not tighten an existing destination.
    chmodSync(filePath, mode);
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

function ensureConfigDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
}

export interface KontrolMutationOptions {
  mutateConfig?: (current: KontrolUserConfig) => KontrolUserConfig;
  mutateAuth?: (current: KontrolAuthConfig) => KontrolAuthConfig;
  validate?: (files: KontrolFiles) => void;
  env?: NodeJS.ProcessEnv;
}

function sleepMsSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin */ }
  }
}

function writeJsonFileDirect(filePath: string, value: unknown, mode: number): void {
  const contents = JSON.stringify(value, null, 2) + "\n";
  const descriptor = openSync(filePath, "wx", mode);
  try {
    writeFileSync(descriptor, contents, { encoding: "utf8" });
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  chmodSync(filePath, mode);
}

/**
 * P0 #3 & #4: Atomic, non-destructive config/auth mutation transaction.
 *
 * Enforces:
 *   1. Exclusive lock acquisition on ~/.kontrol/.config-mutation.lock
 *   2. Deep preservation of unowned config and auth properties
 *   3. Pre-flight validation before touching any live destination files
 *   4. fsync-backed staging to temporary files with mode 0600
 *   5. Atomic renames with full rollback to prior bytes on failure
 *   6. Never deletes existing valid config or auth on error
 */
export function updateKontrolFilesAtomically(
  options: KontrolMutationOptions,
): KontrolFiles {
  const env = options.env ?? process.env;
  const dir = kontrolConfigDir(env);
  ensureConfigDirectory(dir);
  const configPath = join(dir, "config.json");
  const authPath = join(dir, "auth.json");

  const lockPath = join(dir, ".config-mutation.lock");
  let lockFd: number | undefined;
  const deadline = Date.now() + 3000;
  while (lockFd === undefined) {
    try {
      lockFd = openSync(lockPath, "wx", 0o600);
      writeFileSync(lockFd, `${process.pid}\n${Date.now()}\n`, { encoding: "utf8" });
      fsyncSync(lockFd);
    } catch (err: any) {
      if (err?.code === "EEXIST") {
        try {
          const content = readFileSync(lockPath, "utf8").trim().split("\n");
          const lockPid = parseInt(content[0] || "", 10);
          if (lockPid && lockPid !== process.pid) {
            let running = false;
            try {
              process.kill(lockPid, 0);
              running = true;
            } catch {
              running = false;
            }
            if (!running) {
              rmSync(lockPath, { force: true });
              continue;
            }
          }
        } catch {
          // ignore read error
        }
        if (Date.now() >= deadline) {
          throw new Error(`Failed to acquire config mutation lock at ${lockPath}: lock is held by another process.`);
        }
        sleepMsSync(50);
      } else {
        throw err;
      }
    }
  }

  const stagedFiles: string[] = [];
  try {
    const configExists = existsSync(configPath);
    const authExists = existsSync(authPath);
    if (authExists) {
      assertPrivateAuthFile(authPath);
    }

    const origConfigRaw = configExists ? readFileSync(configPath, "utf8") : undefined;
    const origAuthRaw = authExists ? readFileSync(authPath, "utf8") : undefined;

    const currentConfig: KontrolUserConfig = configExists ? JSON.parse(origConfigRaw!) : {};
    const currentAuth: KontrolAuthConfig = authExists ? JSON.parse(origAuthRaw!) : {};

    const nextConfig = options.mutateConfig
      ? options.mutateConfig({ ...currentConfig })
      : currentConfig;
    const nextAuth = options.mutateAuth
      ? options.mutateAuth({ ...currentAuth })
      : currentAuth;

    const proposedFiles: KontrolFiles = {
      dir,
      configPath,
      authPath,
      configExists: true,
      authExists: true,
      config: nextConfig,
      auth: nextAuth,
    };

    if (options.validate) {
      options.validate(proposedFiles);
    }

    const tmpSuffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
    const tmpConfigPath = join(dir, `.config.json.tmp-${tmpSuffix}`);
    const tmpAuthPath = join(dir, `.auth.json.tmp-${tmpSuffix}`);

    let configStaged = false;
    if (options.mutateConfig || !configExists) {
      writeJsonFileDirect(tmpConfigPath, nextConfig, 0o600);
      stagedFiles.push(tmpConfigPath);
      configStaged = true;
    }

    let authStaged = false;
    if (options.mutateAuth || !authExists) {
      writeJsonFileDirect(tmpAuthPath, nextAuth, 0o600);
      stagedFiles.push(tmpAuthPath);
      authStaged = true;
    }

    try {
      if (authStaged) {
        renameSync(tmpAuthPath, authPath);
        chmodSync(authPath, 0o600);
      }
      if (configStaged) {
        renameSync(tmpConfigPath, configPath);
        chmodSync(configPath, 0o600);
      }
    } catch (renameErr) {
      if (origAuthRaw !== undefined) {
        writeFileSync(authPath, origAuthRaw, { mode: 0o600 });
      } else if (authStaged && existsSync(authPath)) {
        rmSync(authPath, { force: true });
      }
      if (origConfigRaw !== undefined) {
        writeFileSync(configPath, origConfigRaw, { mode: 0o600 });
      } else if (configStaged && existsSync(configPath)) {
        rmSync(configPath, { force: true });
      }
      throw renameErr;
    }

    return loadKontrolFiles(env);
  } finally {
    for (const f of stagedFiles) {
      try { rmSync(f, { force: true }); } catch { /* ignore */ }
    }
    if (lockFd !== undefined) {
      try { closeSync(lockFd); } catch { /* ignore */ }
      try { rmSync(lockPath, { force: true }); } catch { /* ignore */ }
    }
  }
}

/** Repair permissions on ~/.kontrol (0700) and ~/.kontrol/auth.json (0600). */
export function repairKontrolPermissions(env: NodeJS.ProcessEnv = process.env): { configDirRepaired: boolean; authFileRepaired: boolean } {
  const dir = kontrolConfigDir(env);
  let configDirRepaired = false;
  let authFileRepaired = false;
  if (existsSync(dir)) {
    chmodSync(dir, 0o700);
    configDirRepaired = true;
  }
  const authPath = kontrolAuthPath(env);
  if (existsSync(authPath)) {
    const stat = lstatSync(authPath);
    if (stat.isFile() && !stat.isSymbolicLink()) {
      chmodSync(authPath, 0o600);
      authFileRepaired = true;
    }
  }
  return { configDirRepaired, authFileRepaired };
}
