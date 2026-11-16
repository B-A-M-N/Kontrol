import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHomePath } from "./roots.js";

/** P1.9: an auxiliary production component managed beside the core unit.
 * `adapter` components wrap a local ACP adapter entrypoint; `tunnel` runs the
 * Secure MCP Tunnel client. Command argv entries equal "@ARTIFACT" are
 * substituted with the installed immutable release path at install time. */
export interface KontrolServiceComponent {
  name: string;
  kind: "adapter" | "tunnel";
  command: string[];
  port?: number;
  required?: boolean;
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
  /** P1.9: auxiliary production components installed as their own systemd
   * user units beside kontrol-core.service (plus kontrol.target). Empty or
   * omitted keeps the documented core-only production scope. */
  serviceComponents?: KontrolServiceComponent[];
}

export interface KontrolAuthConfig {
  ownerToken?: string;
  /** Tunnel-mode reviewer assertion secret (0600 auth.json), injected by the
   * managed tunnel as X-Kontrol-Tunnel-Reviewer. KONTROL_TUNNEL_REVIEWER_SECRET
   * or KONTROL_ACP_REVIEWER_SECRET in the environment take precedence. */
  tunnelReviewerSecret?: string;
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
  if (env.KONTROL_CONFIG_DIR) return resolve(expandHomePath(env.KONTROL_CONFIG_DIR));
  return resolve(expandHomePath(join(homedir(), ".kontrol")));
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

export function loadKontrolFiles(env: NodeJS.ProcessEnv = process.env): KontrolFiles {
  const dir = kontrolConfigDir(env);
  const configPath = join(dir, "config.json");
  const authPath = join(dir, "auth.json");
  const configExists = existsSync(configPath);
  const authExists = existsSync(authPath);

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
