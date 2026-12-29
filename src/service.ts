import { randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { isSameArtifactTrack } from "./deployment/active-generation.js";
import {
  closeQualificationWindow,
  openQualificationWindow,
  reconcileQualificationWindow,
  type QualificationWindowPolicy,
} from "./deployment/qualification-window.js";
import { loadConfig } from "./config.js";
import { resolveContractRequiredQualificationKinds } from "./operational-capability-contract.mjs";
import { resolveQualificationContext } from "./qualification/qualification-context.js";
import { QUALIFICATION_KINDS, type QualificationKind } from "./qualification/runtime-receipts.js";
import { writeDeploymentAdmissionEvidence } from "./release-evidence.js";
import {
  loadRollbackCapsule,
  rollbackCapsuleDir,
  rollbackCapsuleManifestPath,
  safeDeploymentSegment,
  writeFileAtomic,
  writeRollbackCapsule,
  type LoadedRollbackCapsule,
  type RollbackCapsuleReference,
} from "./deployment/rollback-capsule.js";
import {
  assertNotInKontrolServiceCgroup,
  detectKontrolServiceCgroup,
  launchExternalDeploymentWorker,
} from "./deployment/worker-launcher.js";
import type {
  DeploymentRecord,
  DeploymentRecoveryResult,
  DeploymentTransactionInspection,
  ExternalDeploymentWorkerLaunch,
  InstalledServiceState,
  ManagedDeploymentIdentity,
  MemberEnablementRestore,
  ServiceBuild,
  ServiceCommandDependencies,
  ServicePaths,
  TunnelChannelState,
  UnitProbeState,
  UpgradeCrashCheckpoint,
} from "./deployment/types.js";
import {
  TUNNEL_CORE_WAIT_TIMEOUT_MS,
  componentServiceName,
  readServiceComponents,
  renderComponentServiceUnit,
  renderKontrolTargetUnit,
  renderServiceComponentUnit,
  renderUserServiceUnit,
  systemdQuote,
} from "./deployment/unit-renderer.js";
import { homeDirForEnv, loadKontrolFiles, type KontrolServiceComponent } from "./user-config.js";
import {
  aggregateLifecycleStatus,
  buildLifecycleManifest,
  preflightArtifactCompatibility,
  type ComponentLiveness,
} from "./lifecycle-coordinator.js";
import { loadPolicyConfig, policyCanAsk } from "./policy.js";
import { acquireDeploymentLock, releaseDeploymentLock, type DeploymentLockHandle } from "./deployment-lock.js";
import { markMigrationRollbackWindowComplete, restoreDeploymentDatabaseBackup } from "./db/deployment-backup.js";
import { assertArtifactContent } from "./release-integrity.js";

export {
  loadRollbackCapsule,
  rollbackCapsuleDir,
  rollbackCapsuleManifestPath,
  detectKontrolServiceCgroup,
  TUNNEL_CORE_WAIT_TIMEOUT_MS,
  componentServiceName,
  readServiceComponents,
  renderComponentServiceUnit,
  renderKontrolTargetUnit,
  renderServiceComponentUnit,
  renderUserServiceUnit,
};

export type {
  DeploymentRecord,
  DeploymentRecoveryResult,
  DeploymentTransactionInspection,
  ExternalDeploymentWorkerLaunch,
  InstalledServiceState,
  ManagedDeploymentIdentity,
  MemberEnablementRestore,
  ServiceBuild,
  ServiceCommandDependencies,
  ServicePaths,
  TunnelChannelState,
  UnitProbeState,
  UpgradeCrashCheckpoint,
};

function defaultDataRoot(env: NodeJS.ProcessEnv): string {
  return join(env.XDG_DATA_HOME ?? join(homeDirForEnv(env), ".local", "share"), "kontrol");
}

function defaultStateDir(env: NodeJS.ProcessEnv): string {
  const files = loadKontrolFiles(env);
  return resolve(env.KONTROL_STATE_DIR ?? files.config.stateDir ?? defaultDataRoot(env));
}

/**
 * Systemd-backend ownership: dataRoot + releasesRoot are the *installed*
 * store (~/.local/share/kontrol/releases). The tmux/source-checkout launcher
 * (start-all.sh) owns a separate store at <checkout>/releases. The two stores
 * are never interchangeable: a tmux launch that selects a systemd artifact
 * must import it (verified, atomic) into the tmux store before activation,
 * and must never mutate service.json / the installed record as a shortcut.
 * stateDir (shared generation.json) lives under the same data root by default,
 * which is why artifact ownership must be explicit in the record.
 */
function sanitizeInstanceId(raw: string): string {
  const cleaned = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/.test(cleaned)) {
    throw new Error(`Invalid Kontrol instanceId: ${JSON.stringify(raw)}. Use lowercase letters, digits, and dashes (max 39 chars).`);
  }
  return cleaned;
}

export function resolveAggregateTargetName(paths: Pick<ServicePaths, "aggregateTargetName" | "instanceId">): string {
  if (paths.aggregateTargetName?.trim()) return paths.aggregateTargetName.trim();
  const id = paths.instanceId?.trim();
  if (id && id !== "default" && id !== "core") return `kontrol-${id}.target`;
  return "kontrol.target";
}

function resolveInstanceId(paths: Pick<ServicePaths, "instanceId" | "serviceName">): string {
  if (paths.instanceId?.trim()) return paths.instanceId.trim();
  return "default";
}

function canonicalPath(rawPath: string): string {
  const abs = resolve(rawPath);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  // Walk up to the deepest existing ancestor so symlinks in parent directories
  // are still canonicalized before the target file/dir is created.
  const trailing: string[] = [];
  let cursor = abs;
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) return abs;
    trailing.unshift(cursor.slice(parent.length + (parent.endsWith("/") ? 0 : 1)));
    cursor = parent;
    if (existsSync(cursor)) {
      try {
        return join(realpathSync(cursor), ...trailing);
      } catch {
        return abs;
      }
    }
  }
}

function parseListeningPortsFromEnvFile(envFilePath: string): number[] {
  if (!existsSync(envFilePath)) return [];
  let raw = "";
  try {
    raw = readFileSync(envFilePath, "utf8");
  } catch {
    return [];
  }
  const ports = new Set<number>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^(?:export\s+)?(PORT|KONTROL_PORT|KONTROL_PUBLIC_MCP_PORT)\s*=\s*["']?(\d{1,5})["']?/);
    if (match) {
      const p = Number(match[2]);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) ports.add(p);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

function buildDeploymentIdentity(
  paths: ServicePaths,
  components: readonly KontrolServiceComponent[],
): ManagedDeploymentIdentity {
  const instanceId = resolveInstanceId(paths);
  const ownedMemberUnits = components
    .map((c) => componentServiceName(c.name, instanceId))
    .filter((unit) => unit !== paths.serviceName)
    .sort();
  const listeningPorts = parseListeningPortsFromEnvFile(paths.environmentFile);
  return {
    instanceId,
    stateDir: canonicalPath(paths.stateDir),
    coreServiceName: paths.serviceName,
    aggregateTargetName: resolveAggregateTargetName(paths),
    ownedMemberUnits,
    dataRoot: canonicalPath(paths.dataRoot),
    stateManifestPath: canonicalPath(paths.statePath),
    environmentFile: canonicalPath(paths.environmentFile),
    ...(listeningPorts.length > 0 ? { listeningPorts } : {}),
  };
}

/**
 * R22-010: Validate that caller-derived `paths` do not conflict with the
 * authoritative installed ownership manifest before executing any mutating
 * lifecycle operation (`start`, `stop`, `restart`, `uninstall`,
 * `recover-deployment`, `recover-tunnel`).
 */
export function assertInstalledOwnershipMatchesPaths(
  paths: ServicePaths,
  installed: InstalledServiceState,
  operation: string,
): void {
  const identity = installed.deploymentIdentity;
  if (!identity) {
    if (installed.serviceName && installed.serviceName !== paths.serviceName) {
      throw new Error(
        `Refusing ${operation}: installed manifest owns core service ${installed.serviceName}, not ${paths.serviceName}.`,
      );
    }
    return;
  }
  if (identity.coreServiceName !== paths.serviceName) {
    throw new Error(
      `Refusing ${operation}: installed instance "${identity.instanceId}" owns core service ${identity.coreServiceName}, not ${paths.serviceName}.`,
    );
  }
  const requestedTarget = resolveAggregateTargetName(paths);
  if (identity.aggregateTargetName && identity.aggregateTargetName !== requestedTarget) {
    throw new Error(
      `Refusing ${operation}: installed instance "${identity.instanceId}" owns target ${identity.aggregateTargetName}, not ${requestedTarget}.`,
    );
  }
  if (identity.stateDir && canonicalPath(identity.stateDir) !== canonicalPath(paths.stateDir)) {
    throw new Error(
      `Refusing ${operation}: installed instance "${identity.instanceId}" owns stateDir ${identity.stateDir}, not ${paths.stateDir}.`,
    );
  }
  if (identity.dataRoot && canonicalPath(identity.dataRoot) !== canonicalPath(paths.dataRoot)) {
    throw new Error(
      `Refusing ${operation}: installed instance "${identity.instanceId}" owns dataRoot ${identity.dataRoot}, not ${paths.dataRoot}.`,
    );
  }
  if (identity.environmentFile && canonicalPath(identity.environmentFile) !== canonicalPath(paths.environmentFile)) {
    throw new Error(
      `Refusing ${operation}: installed instance "${identity.instanceId}" owns environmentFile ${identity.environmentFile}, not ${paths.environmentFile}.`,
    );
  }
}

function ownedMemberUnitsFromState(
  installed: InstalledServiceState | undefined,
  serviceName: string,
  instanceId?: string,
): string[] {
  if (!installed) return [];
  if (installed.deploymentIdentity?.ownedMemberUnits) {
    return [...new Set(installed.deploymentIdentity.ownedMemberUnits)]
      .filter((unit) => unit && unit !== serviceName)
      .sort();
  }
  const effectiveInstanceId = installed.deploymentIdentity?.instanceId ?? instanceId;
  if (installed.serviceComponents?.length) {
    return [...new Set(installed.serviceComponents.map((c) => componentServiceName(c.name, effectiveInstanceId)))]
      .filter((unit) => unit !== serviceName)
      .sort();
  }
  return [];
}

function extractSystemdDirective(unitText: string, key: string): string | undefined {
  const match = unitText.match(new RegExp(`^${key}=(.+)$`, "m"));
  if (!match) return undefined;
  const raw = match[1]!.trim();
  if (raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\\\", "\\");
  }
  return raw;
}

function extractSystemdEnvVar(unitText: string, envKey: string): string | undefined {
  const regex = new RegExp(`^Environment=(?:"${envKey}=([^"]*)"|${envKey}=(.+))$`, "m");
  const match = unitText.match(regex);
  if (!match) return undefined;
  return (match[1] ?? match[2])?.trim();
}

/**
 * R21-011 / R22-009: Fail-closed multi-instance ownership collision preflight.
 *
 * Refuses install/upgrade BEFORE any byte is mutated when any target unit file
 * or sibling `service.json` manifest belongs to a different Kontrol instance
 * (colliding canonical stateDir, dataRoot, environmentFile, listening ports,
 * coreServiceName, aggregateTargetName, or ownedMemberUnits) OR when an
 * existing unit file or sibling manifest affecting candidate resources is
 * unreadable or unparseable.
 */
export function resolveSystemdOwnershipLockDir(paths: Pick<ServicePaths, "unitPath">): string {
  return join(canonicalPath(dirname(paths.unitPath)), ".kontrol-ownership-lock");
}

/**
 * R23-004: Structurally validate a sibling or installed `service.json`
 * ownership manifest so incomplete or unattributable JSON objects fail closed
 * rather than silently skipping collision checks.
 */
export function validateOwnershipManifest(parsed: unknown, manifestPath: string): InstalledServiceState {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`manifest ${manifestPath} root is not a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  const reqString = (field: string): string => {
    const val = obj[field];
    if (typeof val !== "string" || !val.trim()) {
      throw new Error(`manifest ${manifestPath} is missing required string field "${field}"`);
    }
    return val.trim();
  };
  reqString("serviceName");

  if (obj.deploymentIdentity !== undefined) {
    if (!obj.deploymentIdentity || typeof obj.deploymentIdentity !== "object" || Array.isArray(obj.deploymentIdentity)) {
      throw new Error(`manifest ${manifestPath} has invalid "deploymentIdentity" object`);
    }
    const id = obj.deploymentIdentity as Record<string, unknown>;
    for (const field of ["instanceId", "stateDir", "coreServiceName", "aggregateTargetName"] as const) {
      if (typeof id[field] !== "string" || !(id[field] as string).trim()) {
        throw new Error(`manifest ${manifestPath} deploymentIdentity is missing required string field "${field}"`);
      }
    }
    if (!Array.isArray(id.ownedMemberUnits) || !id.ownedMemberUnits.every((u) => typeof u === "string" && u.trim().length > 0)) {
      throw new Error(`manifest ${manifestPath} deploymentIdentity.ownedMemberUnits must be a string array`);
    }
    if (
      id.listeningPorts !== undefined
      && (!Array.isArray(id.listeningPorts) || !id.listeningPorts.every((p) => typeof p === "number" && Number.isInteger(p) && p > 0 && p <= 65535))
    ) {
      throw new Error(`manifest ${manifestPath} deploymentIdentity.listeningPorts must be an array of valid port integers`);
    }
    for (const optPath of ["dataRoot", "stateManifestPath", "environmentFile"] as const) {
      if (id[optPath] !== undefined && (typeof id[optPath] !== "string" || !(id[optPath] as string).trim())) {
        throw new Error(`manifest ${manifestPath} deploymentIdentity.${optPath} must be a non-empty string when present`);
      }
    }
  } else {
    // Legacy manifest without explicit deploymentIdentity must still provide
    // complete installed-service attribution fields; empty/partial JSON fails closed.
    reqString("deploymentId");
    reqString("artifactPath");
    reqString("buildId");
    reqString("installedAt");
  }
  return parsed as InstalledServiceState;
}

export function assertNoInstanceOwnershipCollision(
  paths: ServicePaths,
  components: readonly KontrolServiceComponent[],
  env: NodeJS.ProcessEnv = process.env,
): void {
  const instanceId = resolveInstanceId(paths);
  const targetName = resolveAggregateTargetName(paths);
  const nextMembers = components
    .map((c) => componentServiceName(c.name, instanceId))
    .filter((unit) => unit !== paths.serviceName);
  const candidateUnits = [paths.serviceName, targetName, ...nextMembers];
  const configRoot = dirname(paths.unitPath);
  const myDataRoot = canonicalPath(paths.dataRoot);
  const myStateDir = canonicalPath(paths.stateDir);
  const myEnvFile = canonicalPath(paths.environmentFile);
  const myStatePath = canonicalPath(paths.statePath);
  const myPorts = parseListeningPortsFromEnvFile(paths.environmentFile);

  // 1. Inspect existing systemd unit files for foreign instance ownership.
  //    R22-009: Unreadable existing candidate unit files FAIL CLOSED.
  for (const unit of candidateUnits) {
    const unitFile = join(configRoot, unit);
    if (!existsSync(unitFile)) continue;
    let text = "";
    try {
      text = readFileSync(unitFile, "utf8");
    } catch (error) {
      throw new Error(
        `Refusing deployment: existing unit file ${unitFile} cannot be read to verify ownership (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
    const existingWorkingDir = extractSystemdDirective(text, "WorkingDirectory");
    if (existingWorkingDir && canonicalPath(existingWorkingDir) !== myDataRoot) {
      throw new Error(
        `Refusing deployment: unit ${unit} is already owned by a different Kontrol instance (WorkingDirectory=${existingWorkingDir}, expected ${myDataRoot}).`,
      );
    }
    const existingStateDir = extractSystemdEnvVar(text, "KONTROL_STATE_DIR");
    if (existingStateDir && canonicalPath(existingStateDir) !== myStateDir) {
      throw new Error(
        `Refusing deployment: unit ${unit} is already owned by a different Kontrol instance (KONTROL_STATE_DIR=${existingStateDir}, expected ${myStateDir}).`,
      );
    }
    const existingEnvFile = extractSystemdDirective(text, "EnvironmentFile");
    if (existingEnvFile) {
      const normalizedEnvFile = canonicalPath(existingEnvFile.replace(/^-/, ""));
      if (normalizedEnvFile !== myEnvFile) {
        throw new Error(
          `Refusing deployment: unit ${unit} uses a different EnvironmentFile (${normalizedEnvFile}, expected ${myEnvFile}).`,
        );
      }
    }
    if (unit !== paths.serviceName && unit !== targetName) {
      const existingPartOf = extractSystemdDirective(text, "PartOf");
      if (existingPartOf && existingPartOf !== targetName) {
        throw new Error(
          `Refusing deployment: auxiliary unit ${unit} already belongs to target ${existingPartOf} (expected ${targetName}).`,
        );
      }
    }
  }

  // 2. Inspect sibling instance manifests (default root + instances/* + sibling dirs).
  const candidateManifestPaths = new Set<string>();
  const baseDataRoot = canonicalPath(defaultDataRoot(env));
  const defaultSystemdDir = canonicalPath(join(resolve(join(homeDirForEnv(env), ".config")), "systemd", "user"));
  const isDefaultSystemdDir = canonicalPath(configRoot) === defaultSystemdDir;
  const baseManifestPath = join(baseDataRoot, "service.json");
  candidateManifestPaths.add(baseManifestPath);
  for (const scanRoot of new Set([join(baseDataRoot, "instances"), dirname(myDataRoot)])) {
    if (!existsSync(scanRoot)) continue;
    let entries;
    try {
      entries = readdirSync(scanRoot, { withFileTypes: true });
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno?.code === "ENOENT") continue;
      const isForeignDefaultScanRoot =
        !isDefaultSystemdDir
        && canonicalPath(scanRoot) === canonicalPath(join(baseDataRoot, "instances"))
        && canonicalPath(scanRoot) !== canonicalPath(dirname(myDataRoot));
      if (isForeignDefaultScanRoot) continue;
      // R23-004: Fail closed when ownership directory enumeration is incomplete.
      throw new Error(
        `Refusing deployment: unable to enumerate sibling instance directory ${scanRoot} to verify ownership (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      candidateManifestPaths.add(join(scanRoot, entry.name, "service.json"));
    }
  }

  const candidateUnitSet = new Set(candidateUnits);
  for (const manifestPath of candidateManifestPaths) {
    if (canonicalPath(manifestPath) === myStatePath) continue;
    if (!existsSync(manifestPath)) continue;
    const isForeignDefaultRoot =
      !isDefaultSystemdDir
      && (canonicalPath(manifestPath) === canonicalPath(baseManifestPath)
        || canonicalPath(manifestPath).startsWith(`${join(baseDataRoot, "instances")}/`))
      && !canonicalPath(manifestPath).startsWith(`${dirname(myDataRoot)}/`);

    // R22-009 & R23-004: An unreadable, unparseable, or structurally incomplete
    // sibling manifest affecting this deployment's scope MUST fail closed.
    let other: InstalledServiceState | undefined;
    try {
      const raw = readFileSync(manifestPath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      other = validateOwnershipManifest(parsed, manifestPath);
    } catch (error) {
      if (!isForeignDefaultRoot) {
        throw new Error(
          `Refusing deployment: sibling instance manifest ${manifestPath} is unreadable or corrupted (${error instanceof Error ? error.message : String(error)}).`,
        );
      }
      continue;
    }

    const otherId = other.deploymentIdentity?.instanceId ?? other.serviceName ?? manifestPath;
    const otherStateDir = other.deploymentIdentity?.stateDir;
    if (otherStateDir && canonicalPath(otherStateDir) === myStateDir) {
      throw new Error(
        `Refusing deployment: stateDir ${myStateDir} collides with existing Kontrol instance "${otherId}" (${manifestPath}).`,
      );
    }
    const otherEnvFile = other.deploymentIdentity?.environmentFile;
    if (otherEnvFile && canonicalPath(otherEnvFile) === myEnvFile) {
      throw new Error(
        `Refusing deployment: environmentFile ${myEnvFile} collides with existing Kontrol instance "${otherId}" (${manifestPath}).`,
      );
    }
    const otherDataRoot = other.deploymentIdentity?.dataRoot;
    if (otherDataRoot && canonicalPath(otherDataRoot) === myDataRoot) {
      throw new Error(
        `Refusing deployment: dataRoot ${myDataRoot} collides with existing Kontrol instance "${otherId}" (${manifestPath}).`,
      );
    }
    if (isForeignDefaultRoot) continue;

    // R22-009: Check configured listening endpoint collisions across co-located instances.
    const otherPorts = other.deploymentIdentity?.listeningPorts
      ?? (otherEnvFile ? parseListeningPortsFromEnvFile(otherEnvFile) : []);
    if (myPorts.length > 0 && otherPorts.length > 0) {
      const overlap = myPorts.filter((p) => otherPorts.includes(p));
      if (overlap.length > 0) {
        throw new Error(
          `Refusing deployment: listening port(s) ${overlap.join(", ")} collide with existing Kontrol instance "${otherId}" (${manifestPath}).`,
        );
      }
    }

    const otherCore = other.deploymentIdentity?.coreServiceName ?? other.serviceName;
    if (otherCore && otherCore === paths.serviceName) {
      throw new Error(
        `Refusing deployment: coreServiceName ${paths.serviceName} collides with existing Kontrol instance "${otherId}" (${manifestPath}).`,
      );
    }
    const otherTarget = other.deploymentIdentity?.aggregateTargetName;
    if (otherTarget && otherTarget === targetName) {
      throw new Error(
        `Refusing deployment: aggregateTargetName ${targetName} collides with existing Kontrol instance "${otherId}" (${manifestPath}).`,
      );
    }
    const otherMembers = ownedMemberUnitsFromState(other, otherCore ?? "", other.deploymentIdentity?.instanceId);
    for (const member of otherMembers) {
      if (candidateUnitSet.has(member)) {
        throw new Error(
          `Refusing deployment: auxiliary unit ${member} collides with existing Kontrol instance "${otherId}" (${manifestPath}).`,
        );
      }
    }
  }
}

export function servicePaths(env: NodeJS.ProcessEnv = process.env): ServicePaths {
  const configHome = resolve(env.XDG_CONFIG_HOME ?? join(homeDirForEnv(env), ".config"));
  const explicitInstanceId = env.KONTROL_INSTANCE_ID?.trim()
    ? sanitizeInstanceId(env.KONTROL_INSTANCE_ID)
    : undefined;
  const isNamedInstance = Boolean(
    explicitInstanceId && explicitInstanceId !== "default" && explicitInstanceId !== "core",
  );
  const serviceName = env.KONTROL_USER_SERVICE_NAME?.trim()
    || (isNamedInstance
      ? `kontrol-${explicitInstanceId}.service`
      : "kontrol-core.service");
  const aggregateTargetName = env.KONTROL_AGGREGATE_TARGET_NAME?.trim()
    || (isNamedInstance
      ? `kontrol-${explicitInstanceId}.target`
      : "kontrol.target");
  const instanceId = isNamedInstance ? explicitInstanceId! : "default";
  // R21-011: Non-default named instances default to isolated per-instance
  // dataRoot, stateDir, and environmentFile so they cannot collide with the
  // production default instance even if individual path overrides are omitted.
  const dataRoot = resolve(
    env.KONTROL_SERVICE_DATA_DIR
    ?? (isNamedInstance
      ? join(defaultDataRoot(env), "instances", explicitInstanceId!)
      : defaultDataRoot(env)),
  );
  const stateDir = isNamedInstance && !env.KONTROL_STATE_DIR
    ? dataRoot
    : defaultStateDir(env);
  const environmentFile = resolve(
    env.KONTROL_USER_ENV_FILE
    ?? (isNamedInstance
      ? join(configHome, "kontrol", "instances", explicitInstanceId!, "environment")
      : join(configHome, "kontrol", "environment")),
  );
  const configRoot = join(configHome, "systemd", "user");
  return {
    dataRoot,
    releasesRoot: join(dataRoot, "releases"),
    statePath: join(dataRoot, "service.json"),
    stateDir,
    unitPath: join(configRoot, serviceName),
    environmentFile,
    serviceName,
    instanceId,
    aggregateTargetName,
  };
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function deploymentRecordPath(paths: ServicePaths, deploymentId: string): string {
  return join(paths.stateDir, `deployment.${deploymentId}.json`);
}

function writeDeploymentRecord(paths: ServicePaths, record: DeploymentRecord): void {
  writeJsonAtomic(deploymentRecordPath(paths, record.deploymentId), record);
}

function updateDeploymentRecord(paths: ServicePaths, record: DeploymentRecord, patch: Partial<DeploymentRecord>): DeploymentRecord {
  const next = { ...record, ...patch, updatedAt: new Date().toISOString() };
  writeDeploymentRecord(paths, next);
  return next;
}

function compiledArtifactPath(): string {
  return dirname(fileURLToPath(import.meta.url));
}

export type LiveDatabaseInspection =
  /** No database file exists yet: a fresh install with nothing to be compatible with. */
  | { status: "absent" }
  /** The live schema version was read without mutation. */
  | { status: "ok"; schemaVersion: number }
  /** A database file exists but its schema version cannot be established. */
  | { status: "unreadable"; reason: string };

/**
 * Inspect the live database schema version without mutating anything. The
 * read-only open can never trigger a migration or a backup. Three outcomes
 * are distinguished: absent (fresh install), ok (a version was read), and
 * unreadable (a file exists but cannot be inspected — corrupt, locked, or
 * pre-migration). Unreadable is never conflated with absent: callers must
 * fail closed instead of skipping compatibility gates.
 */
export function inspectLiveDatabase(stateDir: string): LiveDatabaseInspection {
  const dbPath = join(stateDir, "kontrol.sqlite");
  if (!existsSync(dbPath)) return { status: "absent" };
  let sqlite: Database.Database | undefined;
  try {
    sqlite = new Database(dbPath, { readonly: true });
    const row = sqlite
      .prepare("select max(version) as version from kontrol_schema_migrations")
      .get() as { version?: unknown } | undefined;
    const version = Number(row?.version);
    if (!Number.isInteger(version) || version < 0) {
      return { status: "unreadable", reason: `${dbPath} exists but its schema version is unreadable (${String(row?.version)})` };
    }
    return { status: "ok", schemaVersion: version };
  } catch (error) {
    return { status: "unreadable", reason: `${dbPath} exists but cannot be inspected: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    try {
      sqlite?.close();
    } catch {
      // Read-only probe; close failures carry no state.
    }
  }
}

/**
 * Fail closed when the candidate artifact cannot open the live database.
 * This is the check whose absence left the obsolete 113 build crash-looping
 * against the schema-116 database: the refusal must happen here, before
 * any unit rewrite, process start, or migration — never in the journal
 * after five restarts. An unreadable database blocks the gate instead of
 * skipping it: proceeding without a compatibility verdict risks exactly
 * the crash loop this gate exists to prevent.
 */
function preflightCandidateAgainstLiveDatabase(paths: ServicePaths, candidate: ServiceBuild): void {
  const inspection = inspectLiveDatabase(paths.stateDir);
  if (inspection.status === "absent") return;
  if (inspection.status === "unreadable") {
    throw new Error(`cannot verify candidate ${candidate.buildId} against the live database: ${inspection.reason}`);
  }
  const verdict = preflightArtifactCompatibility(candidate, inspection.schemaVersion);
  if (!verdict.compatible) throw new Error(verdict.reason);
}

/**
 * Production units require their environment file (no `-` optional prefix
 * in the rendered unit). Validate its presence before any mutation without
 * ever logging its contents — install/upgrade must not default into an
 * insecure or incorrect authentication mode when configuration is absent.
 */
function requireServiceEnvironmentFile(paths: ServicePaths): void {
  if (!existsSync(paths.environmentFile)) {
    throw new Error(
      `Kontrol service environment file is missing: ${paths.environmentFile}. Create it before install/upgrade (never inline secrets on the command line).`,
    );
  }
}

/** Byte snapshot of one file; null when absent. */
function snapshotFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Restore a file snapshot; files absent at snapshot time are removed. */
function restoreFileSnapshot(path: string, snapshot: string | null, mode = 0o600): void {
  if (snapshot === null) rmSync(path, { force: true });
  else writeFileAtomic(path, snapshot, mode);
}

/**
 * Byte snapshot of THIS instance's explicitly owned unit files plus its
 * installed state manifest (K20 Phase C).
 *
 * Ownership derives strictly from `service.json` (`deploymentIdentity` /
 * `serviceComponents`) plus this instance's core service and aggregate target.
 * NEVER scans `configRoot` for `/^kontrol-.+\.service$/`, so co-located
 * Kontrol instances are never captured, modified, stopped, or removed.
 */
function snapshotUnitFiles(paths: ServicePaths): Map<string, string | null> {
  const configRoot = dirname(paths.unitPath);
  const targetName = resolveAggregateTargetName(paths);
  const installed = readInstalledState(paths);
  const names = new Set<string>([
    paths.unitPath,
    paths.statePath,
    join(configRoot, targetName),
  ]);
  for (const member of ownedMemberUnitsFromState(installed, paths.serviceName, resolveInstanceId(paths))) {
    names.add(join(configRoot, member));
  }
  const snapshot = new Map<string, string | null>();
  for (const name of names) {
    try {
      snapshot.set(name, readFileSync(name, "utf8"));
    } catch {
      snapshot.set(name, null);
    }
  }
  return snapshot;
}

/** Restore a file snapshot; files absent at snapshot time are removed. */
function restoreUnitFiles(snapshot: Map<string, string | null>, statePath?: string): void {
  for (const [path, content] of snapshot) {
    if (content === null) rmSync(path, { force: true });
    else writeFileAtomic(path, content, path === statePath ? 0o600 : 0o644);
  }
}

/**
 * Delete ONLY managed units that THIS failed transaction added: units in
 * `candidateUnits` that were absent from (or null in) the pre-mutation snapshot.
 * Never scans `configRoot` for unrelated `kontrol-*.service` units belonging
 * to other instances.
 */
function removeUnitsAddedSince(
  snapshot: Map<string, string | null>,
  configRoot: string,
  candidateUnits: readonly string[] = [],
): void {
  for (const unit of candidateUnits) {
    const full = join(configRoot, unit);
    if (!snapshot.has(full) || snapshot.get(full) === null) {
      rmSync(full, { force: true });
    }
  }
}

/**
 * Member units owned by THIS instance before a mutation: derived strictly
 * from the pre-mutation unit snapshot (which only contains this instance's
 * manifest-owned units), excluding the core service, state file, and aggregate
 * target.
 */
function previousMemberUnits(
  snapshot: Map<string, string | null>,
  serviceName: string,
  aggregateTargetName = "kontrol.target",
): string[] {
  const members: string[] = [];
  for (const [path, content] of snapshot.entries()) {
    if (content === null) continue;
    const base = basename(path);
    if (!base.endsWith(".service") || base === serviceName || base === aggregateTargetName) continue;
    members.push(base);
  }
  return members.sort();
}

/** Persistent enablement of pre-existing members: true/false when the query
 * succeeds, null when enablement cannot be determined (fail toward
 * re-enabling on rollback, since our members are meant to be enabled). */
function snapshotMemberEnablement(units: string[], dependencies: ServiceCommandDependencies): Map<string, boolean | null> {
  const enablement = new Map<string, boolean | null>();
  for (const unit of units) enablement.set(unit, probeUnitEnabled(unit, dependencies));
  return enablement;
}

function probeUnitEnabled(unit: string, dependencies: ServiceCommandDependencies): boolean | null {
  if (dependencies.probeUnitEnabled) {
    try {
      return dependencies.probeUnitEnabled(unit);
    } catch {
      return null;
    }
  }
  try {
    const result = spawnSync("systemctl", ["--user", "is-enabled", unit], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const state = String(result.stdout ?? "").trim().toLowerCase();
    if (/^(enabled|enabled-runtime|indirect)\b/.test(state)) return true;
    if (/^(disabled|masked)\b/.test(state)) return false;
    if (result.status !== 0 && /^(disabled|masked)\b/.test(state)) return false;
    return null;
  } catch {
    return null;
  }
}

/** Stop a removed member while systemd still knows it; a unit that is
 * already gone is not a failure. Unexpected errors propagate fail-closed. */
function stopManagedUnit(paths: ServicePaths, unit: string, dependencies: ServiceCommandDependencies): void {
  try {
    systemctl(paths, ["stop", unit], dependencies);
  } catch (error) {
    if (/not loaded|could not be found|not-found|no such file/i.test(error instanceof Error ? error.message : String(error))) return;
    throw error;
  }
}

/** Drop a removed member's persistent enablement; missing units are not a
 * failure. Unexpected errors propagate fail-closed. */
function disableManagedUnit(paths: ServicePaths, unit: string, dependencies: ServiceCommandDependencies): void {
  try {
    systemctl(paths, ["disable", unit], dependencies);
  } catch (error) {
    if (/not loaded|could not be found|not-found|no such file/i.test(error instanceof Error ? error.message : String(error))) return;
    throw error;
  }
}

/** Stop obsolete members while systemd still knows them: this must run
 * before their unit files are deleted, or their processes orphan. */
function stopRemovedMembers(paths: ServicePaths, removed: string[], dependencies: ServiceCommandDependencies): void {
  for (const unit of removed) stopManagedUnit(paths, unit, dependencies);
}

/** Drop obsolete members' persistent enablement after their files are gone
 * so no reboot-persistent symlink survives a removal. */
function disableRemovedMembers(paths: ServicePaths, removed: string[], dependencies: ServiceCommandDependencies): void {
  for (const unit of removed) disableManagedUnit(paths, unit, dependencies);
}

/** Prove no obsolete managed member survived: removal must end in a
 * stopped, disabled unit — never a live process behind a deleted file. */
function verifyNoObsoleteSurvivors(removed: string[], dependencies: ServiceCommandDependencies): void {
  const survivors = removed.filter((unit) => probeUnitActive(unit, dependencies));
  if (survivors.length > 0) {
    throw new Error(`removed members still active after stop: ${survivors.join(", ")}`);
  }
}

/** Rollback-side enablement restore: every previously disabled member is
 * disabled again, every previously enabled member is re-enabled, and
 * candidate-added members are disabled. A prior state that could not be
 * determined is conservatively re-enabled (members are meant to be
 * enabled) but reported under `unresolved` — never silently claimed exact. */
function restoreMemberEnablement(
  paths: ServicePaths,
  previousMembers: string[],
  previousEnablement: Map<string, boolean | null>,
  nextMembers: string[],
  dependencies: ServiceCommandDependencies,
): MemberEnablementRestore {
  const summary: MemberEnablementRestore = { disabled: [], enabled: [], unresolved: [] };
  for (const unit of nextMembers) {
    if (previousMembers.includes(unit)) continue;
    disableManagedUnit(paths, unit, dependencies);
    summary.disabled.push(unit);
  }
  const disable: string[] = [];
  const enable: string[] = [];
  for (const unit of previousMembers) {
    const prior = previousEnablement.get(unit);
    if (prior === false) disable.push(unit);
    else {
      enable.push(unit);
      if (prior !== true) summary.unresolved.push(unit);
    }
  }
  for (const unit of disable) {
    disableManagedUnit(paths, unit, dependencies);
    summary.disabled.push(unit);
  }
  if (enable.length > 0) systemctl(paths, ["enable", ...enable], dependencies);
  summary.enabled.push(...enable);
  return summary;
}

/**
 * K-150-008 / stale-release promotion invariant: the CLI performing the
 * promotion must itself belong to the candidate release. Refuse before any
 * unit, installed pointer, or environment byte is changed.
 */
export interface ReleasePromotionIdentity {
  executingEntryPath: string;
  executingImplementationRoot: string;
  intendedCandidateRoot: string;
}

export function assertExecutingCliMatchesCandidate(
  dependencies: ServiceCommandDependencies,
  candidate: ServiceBuild,
): void {
  const executingEntryPath = dependencies.executingCliPath?.()
    ?? join((dependencies.currentArtifactPath?.() ?? compiledArtifactPath()), "cli.js");
  const executingImplementationRoot = dirname(realpathSync(resolve(executingEntryPath)));
  const intendedCandidateRoot = dependencies.currentArtifactPath
    ? resolve(dependencies.currentArtifactPath())
    : executingImplementationRoot;
  const identity: ReleasePromotionIdentity = { executingEntryPath, executingImplementationRoot, intendedCandidateRoot };
  for (const root of [identity.executingImplementationRoot, identity.intendedCandidateRoot]) {
    if (!existsSync(join(root, "build-meta.json"))) {
      throw new Error(`Release promotion identity has no immutable metadata: ${root}`);
    }
    // Metadata claims are not proof: verify the actual artifact tree bytes.
    assertArtifactContent(root);
  }
  const executing = readServiceBuild(identity.executingImplementationRoot);
  const intended = readServiceBuild(identity.intendedCandidateRoot);
  if (intended.buildId !== candidate.buildId || intended.contentSha256 !== candidate.contentSha256) {
    throw new Error(
      `Refusing stale CLI promotion: intended candidate ${intended.buildId} (${intended.contentSha256}) does not match selected candidate ${candidate.buildId} (${candidate.contentSha256}).`,
    );
  }
  if (executing.buildId !== candidate.buildId || executing.contentSha256 !== candidate.contentSha256) {
    throw new Error(
      `Refusing stale CLI promotion: executing build ${executing.buildId} (${executing.contentSha256}) does not match candidate ${candidate.buildId} (${candidate.contentSha256}).`,
    );
  }
}

export function readServiceBuild(artifactPath: string): ServiceBuild {
  const root = resolve(artifactPath);
  const metadata = readJson<Record<string, unknown>>(join(root, "build-meta.json"));
  if (!metadata || typeof metadata.buildId !== "string" || !metadata.buildId || !existsSync(join(root, "cli.js"))) {
    throw new Error(`Invalid Kontrol release artifact: ${root}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(metadata.buildId)) throw new Error(`Release metadata has an unsafe buildId: ${root}`);
  if (typeof metadata.contentSha256 !== "string" || !/^[a-f0-9]{16,64}$/.test(metadata.contentSha256)) {
    throw new Error(`Release metadata has no valid contentSha256: ${root}`);
  }
  const numberField = (name: string): number => {
    const value = metadata[name];
    if (!Number.isInteger(value) || Number(value) < 0) throw new Error(`Release metadata has invalid ${name}: ${root}`);
    return Number(value);
  };
  const build = {
    artifactPath: root,
    buildId: metadata.buildId,
    contentSha256: metadata.contentSha256,
    schemaVersion: numberField("schemaVersion"),
    minReadableSchemaVersion: numberField("minReadableSchemaVersion"),
    maxReadableSchemaVersion: numberField("maxReadableSchemaVersion"),
  };
  if (build.minReadableSchemaVersion > build.schemaVersion || build.schemaVersion > build.maxReadableSchemaVersion) {
    throw new Error(`Release metadata has incompatible schema bounds: ${root}`);
  }
  return build;
}

function readInstalledState(paths: ServicePaths): InstalledServiceState | undefined {
  const state = readJson<InstalledServiceState>(paths.statePath);
  if (!state) return undefined;
  if (state.serviceName !== paths.serviceName || !state.artifactPath || !state.buildId) {
    throw new Error(`Invalid installed Kontrol service state: ${paths.statePath}`);
  }
  return state;
}

function copyRelease(paths: ServicePaths, build: ServiceBuild): InstalledServiceState & { createdByThisTransaction: boolean } {
  // Verify the source artifact tree before copying: metadata alone is
  // never trusted for installation.
  assertArtifactContent(build.artifactPath);
  mkdirSync(paths.releasesRoot, { recursive: true, mode: 0o700 });
  const destination = join(paths.releasesRoot, build.buildId);
  let createdByThisTransaction = false;
  if (!existsSync(destination)) {
    const temporary = join(paths.releasesRoot, `.install-${build.buildId}-${process.pid}-${randomUUID()}`);
    mkdirSync(temporary, { recursive: true, mode: 0o700 });
    try {
      for (const entry of readdirSync(build.artifactPath)) {
        cpSync(join(build.artifactPath, entry), join(temporary, entry), { recursive: true });
      }
      assertArtifactContent(temporary);
      readServiceBuild(temporary);
      renameSync(temporary, destination);
      createdByThisTransaction = true;
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  } else {
    assertArtifactContent(destination);
    const installed = readServiceBuild(destination);
    if (installed.buildId !== build.buildId || installed.contentSha256 !== build.contentSha256) {
      throw new Error(`Immutable release identity collision at ${destination}`);
    }
  }
  return {
    ...build,
    artifactPath: destination,
    serviceName: paths.serviceName,
    deploymentId: `systemd-${build.buildId}-${randomUUID()}`,
    installedAt: new Date().toISOString(),
    createdByThisTransaction,
  };
}

export {
  TUNNEL_REVIEWER_HEADER_NAME,
  TUNNEL_REVIEWER_SECRET_ENV,
  TUNNEL_REVIEWER_HEADER_ARGS,
  resolveTunnelReviewerCredential,
  tunnelReviewerHeaderState,
  tunnelComponentHasReviewerAuth,
  withTunnelReviewerAuth,
  ensureTunnelReviewerEnvFile,
  materializeTunnelReviewerSecret,
  requireTunnelReviewerWiring,
} from "./service-tunnel-reviewer.js";
export type { TunnelReviewerCredentialSource, TunnelReviewerHeaderState } from "./service-tunnel-reviewer.js";
import {
  materializeTunnelReviewerSecret,
  requireTunnelReviewerWiring,
} from "./service-tunnel-reviewer.js";

function writeUnit(
  paths: ServicePaths,
  state: InstalledServiceState,
  components: KontrolServiceComponent[] = [],
  previousOwnedMembers: readonly string[] = [],
): void {
  const targetName = resolveAggregateTargetName(paths);
  const stateWithIdentity: InstalledServiceState = {
    ...state,
    deploymentIdentity: state.deploymentIdentity ?? buildDeploymentIdentity(paths, components),
  };
  writeJsonAtomic(paths.statePath, stateWithIdentity);
  const unit = renderUserServiceUnit({
    ...stateWithIdentity,
    stateDir: paths.stateDir,
    environmentFile: paths.environmentFile,
    workingDirectory: paths.dataRoot,
    aggregateTargetName: targetName,
  });
  mkdirSync(dirname(paths.unitPath), { recursive: true, mode: 0o700 });
  const temporary = `${paths.unitPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(temporary, unit, { mode: 0o644 });
    renameSync(temporary, paths.unitPath);
  } finally {
    rmSync(temporary, { force: true });
  }
  // P1.9 & K20 Phase C: auxiliary component units + the instance-scoped
  // grouping target. Only units explicitly owned by THIS instance's prior
  // manifest that were removed from configuration are deleted — never scan
  // configRoot for unrelated `kontrol-*.service` files!
  const configRoot = dirname(paths.unitPath);
  for (const component of components) {
    if (component.kind !== "adapter") continue;
    for (const part of component.command) {
      if (!part.includes("@ARTIFACT")) continue;
      const resolvedPart = resolve(part.replaceAll("@ARTIFACT", stateWithIdentity.artifactPath));
      if (!existsSync(resolvedPart)) {
        throw new Error(`Refusing service installation: adapter "${component.name}" entrypoint is missing at ${resolvedPart}.`);
      }
    }
  }
  mkdirSync(configRoot, { recursive: true, mode: 0o700 });
  const activeNames = new Set<string>([paths.serviceName]);
  const instanceId = resolveInstanceId(paths);
  for (const component of components) {
    const name = componentServiceName(component.name, instanceId);
    activeNames.add(name);
    const unitText = renderServiceComponentUnit(component, {
      artifactPath: stateWithIdentity.artifactPath,
      buildId: stateWithIdentity.buildId,
      environmentFile: paths.environmentFile,
      workingDirectory: paths.dataRoot,
      coreServiceName: paths.serviceName,
      aggregateTargetName: targetName,
      instanceId,
    });
    const componentTemp = `${join(configRoot, name)}.tmp-${process.pid}-${randomUUID()}`;
    try {
      writeFileSync(componentTemp, unitText, { mode: 0o644 });
      renameSync(componentTemp, join(configRoot, name));
    } finally {
      rmSync(componentTemp, { force: true });
    }
  }
  // The target graph is generated from the same lifecycle manifest both
  // backends enumerate, so deployed units can never drift from the source.
  const manifest = buildLifecycleManifest({ coreServiceName: paths.serviceName, instanceId, components });
  const targetText = renderKontrolTargetUnit(manifest.filter((c) => c.name !== "core").map((c) => c.systemdUnit), paths.serviceName);
  const targetTemp = `${join(configRoot, targetName)}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(targetTemp, targetText, { mode: 0o644 });
    renameSync(targetTemp, join(configRoot, targetName));
  } finally {
    rmSync(targetTemp, { force: true });
  }
  for (const unitName of previousOwnedMembers) {
    if (activeNames.has(unitName)) continue;
    rmSync(join(configRoot, unitName), { force: true });
  }
}

function systemctl(paths: ServicePaths, args: string[], dependencies: ServiceCommandDependencies): void {
  if (dependencies.systemctl) return dependencies.systemctl(paths, args);
  const result = spawnSync("systemctl", ["--user", ...args], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`systemctl --user ${args.join(" ")} failed with status ${result.status ?? "unknown"}`);
}

function requireSystemd(dependencies: ServiceCommandDependencies): void {
  if (dependencies.requireSystemd) return dependencies.requireSystemd();
  if (process.platform !== "linux") throw new Error("Kontrol service lifecycle is supported on Linux with a systemd user service only.");
  const probe = spawnSync("systemctl", ["--version"], { stdio: "ignore" });
  if (probe.status !== 0) throw new Error("systemctl is required for the Kontrol user service.");
}

async function waitForReady(paths: ServicePaths, expected: InstalledServiceState): Promise<void> {
  const endpoint = `http://127.0.0.1:${readInstalledPort(paths)}/core-readyz`;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) {
        const body = await response.json() as { ok?: boolean };
        const identity = readJson<{ buildId?: string; artifactPath?: string; generationId?: string }>(join(paths.stateDir, "server.identity.json"));
        const lock = readJson<{ buildId?: string; artifactPath?: string; generationId?: string }>(join(paths.stateDir, "runtime.lock"));
        if (body.ok === true && identity?.buildId === expected.buildId && identity.artifactPath === expected.artifactPath && identity.generationId && lock?.buildId === expected.buildId && lock.artifactPath === expected.artifactPath && lock.generationId === identity.generationId) return;
      }
    } catch {
      // The unit may still be binding or restarting; keep the bounded probe.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error(`Kontrol build ${expected.buildId} did not become ready as the exact installed artifact`);
}

/**
 * Test-only error thrown by `dependencies.onUpgradeCheckpoint` to simulate an
 * abrupt process death (e.g. SIGKILL / cgroup termination) without running
 * rollback handlers or clean lock release.
 */
export class DeploymentCrashInjectionError extends Error {
  readonly checkpoint: UpgradeCrashCheckpoint;
  readonly staleLockPid?: number;
  constructor(checkpoint: UpgradeCrashCheckpoint, options: { staleLockPid?: number } = {}) {
    super(`Simulated deployment worker crash at checkpoint ${checkpoint}`);
    this.name = "DeploymentCrashInjectionError";
    this.checkpoint = checkpoint;
    this.staleLockPid = options.staleLockPid;
  }
}

async function withDeploymentLock<T>(
  paths: ServicePaths,
  operation: DeploymentRecord["operation"],
  action: (lock: DeploymentLockHandle, deploymentId: string) => Promise<T>,
  explicitDeploymentId?: string,
): Promise<T> {
  const deploymentId = explicitDeploymentId && /^[A-Za-z0-9._-]{8,128}$/.test(explicitDeploymentId)
    ? explicitDeploymentId
    : `systemd-${operation}-${Date.now()}-${process.pid}-${randomUUID()}`;
  // R23-004: Deterministic lock ordering across instances sharing a systemd
  // user-service namespace:
  //   1. Acquire shared deployment-ownership lock for the systemd namespace.
  //   2. Acquire instance-specific deployment lock in `paths.stateDir`.
  //   3. Execute ownership validation & mutation.
  //   4. Release in reverse order (instance lock, then shared ownership lock).
  const sharedOwnershipLockDir = resolveSystemdOwnershipLockDir(paths);
  const needsSharedLock = canonicalPath(sharedOwnershipLockDir) !== canonicalPath(paths.stateDir);
  const sharedLock = needsSharedLock
    ? await acquireDeploymentLock(sharedOwnershipLockDir, {
        operation: `systemd-ownership-${operation}`,
        deploymentId,
        pid: process.pid,
      })
    : undefined;

  let lock: DeploymentLockHandle | undefined;
  let simulatedCrash: DeploymentCrashInjectionError | undefined;
  try {
    lock = await acquireDeploymentLock(paths.stateDir, {
      operation: `systemd-${operation}`,
      deploymentId,
      pid: process.pid,
    });
    return await action(lock, deploymentId);
  } catch (error) {
    if (error instanceof DeploymentCrashInjectionError) {
      simulatedCrash = error;
    }
    throw error;
  } finally {
    if (lock) {
      if (simulatedCrash) {
        // Simulate a dead worker leaving behind a stale lock file on disk.
        if (simulatedCrash.staleLockPid !== undefined) {
          writeFileAtomic(
            lock.path,
            `${JSON.stringify({ ...lock.record, pid: simulatedCrash.staleLockPid, processStartToken: "started:simulated-crash" }, null, 2)}\n`,
            0o600,
          );
        }
      } else {
        await releaseDeploymentLock(paths.stateDir, lock.record.token);
      }
    }
    if (sharedLock) {
      await releaseDeploymentLock(sharedOwnershipLockDir, sharedLock.record.token);
    }
  }
}

/**
 * Retire any stale active tmux `generation.json` record in the production state
 * directory when systemd assumes or commits authority on a different artifact
 * track. Preserves history rather than deleting the file ad hoc.
 */
export function retireStaleTmuxGeneration(
  stateDir: string,
  activeSystemdBuild: { buildId: string; artifactPath: string },
): boolean {
  const genPath = join(stateDir, "generation.json");
  if (!existsSync(genPath)) return false;
  const gen = readJson<Record<string, unknown>>(genPath);
  if (!gen || gen.status !== "active") return false;
  const genArtifact = typeof gen.artifactPath === "string" ? gen.artifactPath : undefined;
  if (genArtifact && isSameArtifactTrack(activeSystemdBuild.artifactPath, genArtifact)) {
    return false;
  }
  writeJsonAtomic(genPath, {
    ...gen,
    status: "inactive",
    retiredBy: "systemd",
    retiredAt: new Date().toISOString(),
    supersededBySystemdBuildId: activeSystemdBuild.buildId,
    supersededBySystemdArtifactPath: activeSystemdBuild.artifactPath,
  });
  return true;
}

/**
 * Install an independent production CLI launcher at `<dataRoot>/bin/kontrol`
 * so global `kontrol` resolution is completely decoupled from any source
 * checkout (`~/devspace/bin/kontrol.mjs`). Resolves the active systemd release
 * from `service.json` + `server.identity.json` and supports
 * `KONTROL_CLI_RESOLVE_ONLY=true`.
 */
export function installProductionCliLauncher(paths: ServicePaths): string {
  const launcherPath = join(paths.dataRoot, "bin", "kontrol");
  const script = `#!/usr/bin/env node
// Standalone production Kontrol CLI launcher (installed by kontrol service).
// Independent of any source checkout; resolves the committed/live systemd
// release in ${JSON.stringify(paths.stateDir)} and spawns its cli.js.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

const DEFAULT_STATE_DIR = ${JSON.stringify(paths.stateDir)};
const stateDir = process.env.KONTROL_STATE_DIR?.trim() ? resolve(process.env.KONTROL_STATE_DIR.trim()) : DEFAULT_STATE_DIR;

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; }
}
function processStartToken(pid) {
  try {
    const stat = readFileSync(\`/proc/\${pid}/stat\`, "utf8");
    const closingParen = stat.lastIndexOf(")");
    if (closingParen >= 0) {
      const fields = stat.slice(closingParen + 2).trim().split(/\\s+/);
      const startTime = fields[19]; // Linux field 22; fields start at field 3.
      if (startTime) return \`proc:\${startTime}\`;
    }
  } catch {
    // Non-Linux or inaccessible /proc
  }
  return undefined;
}
function isRuntimeIdentityLive(identity) {
  if (!identity || !Number.isInteger(identity.pid) || identity.pid <= 0) return false;
  try { process.kill(identity.pid, 0); } catch { return false; }
  const recordedStart = typeof identity.processStartTime === "string" ? identity.processStartTime.trim() : "";
  if (process.platform === "linux") {
    // K-REV-086: Linux is the production lifecycle platform; require a valid,
    // matching /proc/<pid>/stat start token. Reject missing, empty, or
    // non-proc ("started:") tokens so PID reuse can never masquerade as live.
    if (!recordedStart.startsWith("proc:")) return false;
    return processStartToken(identity.pid) === recordedStart;
  }
  if (recordedStart.startsWith("proc:")) {
    return processStartToken(identity.pid) === recordedStart;
  }
  return recordedStart.startsWith("started:");
}
function normalizeArtifact(candidatePath, expectedBuildId) {
  if (typeof candidatePath !== "string" || !candidatePath.trim()) return undefined;
  const resolved = resolve(candidatePath.trim());
  if (!existsSync(join(resolved, "cli.js")) || !existsSync(join(resolved, "build-meta.json"))) return undefined;
  let canonical;
  try { canonical = realpathSync(resolved); } catch { return undefined; }
  const meta = readJson(join(canonical, "build-meta.json"));
  if (expectedBuildId && meta?.buildId && meta.buildId !== expectedBuildId) return undefined;
  return { artifactPath: canonical, buildId: meta?.buildId || expectedBuildId || null };
}

const serviceManifest = readJson(join(stateDir, "service.json"));
const runtimeIdentity = readJson(join(stateDir, "server.identity.json"));
const liveIdentity = isRuntimeIdentityLive(runtimeIdentity) ? runtimeIdentity : undefined;
const liveArtifact = liveIdentity ? normalizeArtifact(liveIdentity.artifactPath, liveIdentity.buildId) : undefined;
const serviceArtifact = serviceManifest ? normalizeArtifact(serviceManifest.artifactPath, serviceManifest.buildId) : undefined;

let resolved;
if (liveArtifact && serviceArtifact && liveArtifact.artifactPath === serviceArtifact.artifactPath) {
  resolved = { ...serviceArtifact, source: "live_systemd", stateDir };
} else if (liveArtifact) {
  resolved = { ...liveArtifact, source: "live_runtime", stateDir };
} else if (serviceArtifact) {
  resolved = { ...serviceArtifact, source: "committed_service", stateDir };
}

if (!resolved) {
  console.error(\`[kontrol] no valid deployed release found in \${stateDir}\`);
  process.exit(1);
}

if (process.env.KONTROL_CLI_RESOLVE_ONLY === "true") {
  process.stdout.write(\`\${JSON.stringify({
    artifactPath: resolved.artifactPath,
    buildId: resolved.buildId,
    mode: "production_launcher",
    source: resolved.source,
    stateDir: resolved.stateDir,
  })}\\n\`);
  process.exit(0);
}

const entry = join(resolved.artifactPath, "cli.js");
const child = spawn(process.execPath, [entry, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: {
    ...process.env,
    KONTROL_CLI_RESOLVED_ARTIFACT_PATH: resolved.artifactPath,
    ...(resolved.buildId ? { KONTROL_CLI_RESOLVED_BUILD_ID: resolved.buildId } : {}),
  },
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => { try { child.kill(signal); } catch {} });
}
child.on("error", (error) => {
  console.error(\`[kontrol] failed to execute \${entry}: \${error instanceof Error ? error.message : String(error)}\`);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  process.exit(signal ? 1 : (typeof code === "number" ? code : 1));
});
`;
  mkdirSync(dirname(launcherPath), { recursive: true, mode: 0o755 });
  const temp = `${launcherPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(temp, script, { mode: 0o755 });
    chmodSync(temp, 0o755);
    renameSync(temp, launcherPath);
  } finally {
    rmSync(temp, { force: true });
  }
  return launcherPath;
}

/**
 * Reconcile a deployment transaction from its durable journal record
 * (`deployment.<id>.json`), `service.json`, `server.identity.json`, and
 * `deployment.lock`. Allows callers whose transport severed mid-upgrade
 * (such as an MCP session hosted by the restarting service) to distinguish
 * `commit`, `rollback`, `rollback_failed`, `failed`, `in_progress`, and
 * `unknown`.
 */
export function inspectDeploymentTransaction(
  paths: ServicePaths,
  deploymentId?: string,
): DeploymentTransactionInspection {
  let targetId = deploymentId?.trim() || undefined;
  let recordPath: string | undefined;
  if (targetId) {
    recordPath = deploymentRecordPath(paths, targetId);
  } else if (existsSync(paths.stateDir)) {
    const candidates = readdirSync(paths.stateDir)
      .filter((name) => name.startsWith("deployment.") && name.endsWith(".json"))
      .map((name) => {
        const full = join(paths.stateDir, name);
        const parsed = readJson<DeploymentRecord>(full);
        const updatedMs = parsed?.updatedAt ? Date.parse(parsed.updatedAt) : 0;
        return { name, full, parsed, updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0 };
      })
      .filter((entry) => Boolean(entry.parsed?.deploymentId))
      .sort((a, b) => b.updatedMs - a.updatedMs);
    if (candidates[0]) {
      targetId = candidates[0].parsed!.deploymentId;
      recordPath = candidates[0].full;
    }
  }

  const installed = readJson<InstalledServiceState>(paths.statePath);
  const liveIdentity = readJson<{ buildId?: string; artifactPath?: string; pid?: number }>(join(paths.stateDir, "server.identity.json"));
  const lockRecord = readJson<{ deploymentId?: string; pid?: number }>(join(paths.stateDir, "deployment.lock"));
  const lockPidAlive = (() => {
    const pid = lockRecord?.pid;
    if (!Number.isInteger(pid) || (pid as number) <= 0) return false;
    try { process.kill(pid as number, 0); return true; } catch { return false; }
  })();
  const lockHeld = Boolean(lockRecord && lockPidAlive && (!targetId || lockRecord.deploymentId === targetId));

  if (!targetId || !recordPath || !existsSync(recordPath)) {
    return {
      ...(targetId ? { deploymentId: targetId } : {}),
      ...(recordPath ? { recordPath } : {}),
      status: "unknown",
      installedBuildId: installed?.buildId,
      liveBuildId: liveIdentity?.buildId,
      lockHeld,
      detail: targetId
        ? `no deployment journal record found for ${targetId}`
        : `no deployment journal records found in ${paths.stateDir}`,
    };
  }

  const record = readJson<DeploymentRecord>(recordPath);
  if (!record) {
    return {
      deploymentId: targetId,
      recordPath,
      status: "unknown",
      installedBuildId: installed?.buildId,
      liveBuildId: liveIdentity?.buildId,
      lockHeld,
      detail: `deployment journal ${recordPath} is unreadable`,
    };
  }

  const candidateBuildId = record.candidate?.buildId;
  const previousBuildId = record.previous?.buildId;
  const base = {
    deploymentId: record.deploymentId,
    recordPath,
    operation: record.operation,
    stage: record.stage,
    installedBuildId: installed?.buildId,
    liveBuildId: liveIdentity?.buildId,
    ...(candidateBuildId ? { candidateBuildId } : {}),
    ...(previousBuildId ? { previousBuildId } : {}),
    lockHeld,
    ...(record.error ? { error: record.error } : {}),
    updatedAt: record.updatedAt,
  };

  if (record.stage === "rollback_failed") {
    return { ...base, status: "rollback_failed", detail: record.error ?? "rollback failed" };
  }
  if (record.stage === "failed") {
    return { ...base, status: "failed", detail: record.error ?? "deployment failed" };
  }
  if (record.stage === "commit") {
    const wasRollback = record.outcome === "rolled_back"
      || Boolean(record.error && previousBuildId && installed?.buildId === previousBuildId && previousBuildId !== candidateBuildId);
    if (wasRollback) {
      const verified = !previousBuildId || (installed?.buildId === previousBuildId && (!liveIdentity?.buildId || liveIdentity.buildId === previousBuildId));
      return {
        ...base,
        status: verified ? "rollback" : "unknown",
        detail: verified
          ? `rolled back cleanly to build ${previousBuildId ?? "previous"}`
          : `journal indicates rollback to ${previousBuildId ?? "unknown"}, but installed=${installed?.buildId ?? "none"} live=${liveIdentity?.buildId ?? "none"}`,
      };
    }
    const expectedBuild = candidateBuildId ?? previousBuildId;
    const verified = !expectedBuild || (installed?.buildId === expectedBuild && (!liveIdentity?.buildId || liveIdentity.buildId === expectedBuild));
    return {
      ...base,
      status: verified ? "commit" : "unknown",
      detail: verified
        ? `committed build ${expectedBuild ?? "unknown"}`
        : `journal shows commit for ${expectedBuild ?? "unknown"}, but installed=${installed?.buildId ?? "none"} live=${liveIdentity?.buildId ?? "none"}`,
    };
  }
  if (lockHeld) {
    return {
      ...base,
      status: "in_progress",
      detail: `deployment ${record.deploymentId} is actively in stage ${record.stage}`,
    };
  }
  return {
    ...base,
    status: "unknown",
    detail: `deployment ${record.deploymentId} stopped in non-terminal stage ${record.stage} without an active deployment lock`,
  };
}

function makeRecord(deploymentId: string, operation: DeploymentRecord["operation"], previous?: InstalledServiceState, candidate?: InstalledServiceState): DeploymentRecord {
  return { deploymentId, operation, stage: "prepare", ...(previous ? { previous } : {}), ...(candidate ? { candidate } : {}), updatedAt: new Date().toISOString() };
}

async function install(paths: ServicePaths, dependencies: ServiceCommandDependencies, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  requireSystemd(dependencies);
  await withDeploymentLock(paths, "install", async (_lock, deploymentId) => {
    const build = readServiceBuild(dependencies.currentArtifactPath?.() ?? compiledArtifactPath());
    const components = readServiceComponents(env);
    requireTunnelReviewerWiring(components, env);
    // Pre-mutation gates first: candidate/database compatibility is decided
    // before any byte changes. Only then may the environment file be
    // touched, and its prior state is snapshotted so any later failure
    // restores it byte-for-byte.
    preflightCandidateAgainstLiveDatabase(paths, build);
    assertNoInstanceOwnershipCollision(paths, components, env);
    const instanceId = resolveInstanceId(paths);
    const targetName = resolveAggregateTargetName(paths);
    const environmentSnapshot = snapshotFile(paths.environmentFile);
    const unitSnapshot = snapshotUnitFiles(paths);
    const previousMembers = previousMemberUnits(unitSnapshot, paths.serviceName, targetName);
    const previousEnablement = snapshotMemberEnablement(previousMembers, dependencies);
    const nextMembers = components.map((component) => componentServiceName(component.name, instanceId));
    const removedMembers = previousMembers.filter((unit) => !nextMembers.includes(unit));
    const candidateUnits = [paths.serviceName, targetName, ...nextMembers];
    try {
      materializeTunnelReviewerSecret(components, env, paths.environmentFile);
      requireServiceEnvironmentFile(paths);
      const state = {
        ...copyRelease(paths, build),
        deploymentId,
        serviceComponents: components,
        deploymentIdentity: buildDeploymentIdentity(paths, components),
      };
      const record = makeRecord(deploymentId, "install", undefined, state);
      writeDeploymentRecord(paths, record);
      try {
        // Stop obsolete members while systemd still knows them; their files
        // are deleted by writeUnit below.
        stopRemovedMembers(paths, removedMembers, dependencies);
        writeUnit(paths, state, components, previousMembers);
        systemctl(paths, ["daemon-reload"], dependencies);
        disableRemovedMembers(paths, removedMembers, dependencies);
        try { installProductionCliLauncher(paths); } catch { /* best-effort */ }
        try { retireStaleTmuxGeneration(paths.stateDir, state); } catch { /* best-effort */ }
        updateDeploymentRecord(paths, record, { stage: "commit", outcome: "committed" });
      } catch (error) {
        // Best-effort cleanup of this install's own artifacts: only a
        // release directory THIS transaction created is deleted; a
        // pre-existing installed release (even for the same build) is
        // never removed, and units this install added are deleted,
        // while pre-existing units are restored. The deployment journal
        // keeps the failure for audit.
        try {
          if (state.createdByThisTransaction) {
            rmSync(state.artifactPath, { recursive: true, force: true });
          }
        } catch {
          // Leave the orphaned copy rather than masking the original error.
        }
        restoreUnitFiles(unitSnapshot);
        removeUnitsAddedSince(unitSnapshot, dirname(paths.unitPath), candidateUnits);
        try {
          const memberRestore = restoreMemberEnablement(paths, previousMembers, previousEnablement, nextMembers, dependencies);
          if (memberRestore.unresolved.length > 0) {
            throw new Error(`member enablement unresolved for: ${memberRestore.unresolved.join(", ")}`);
          }
        } catch (cleanupError) {
          const reason = error instanceof Error ? error.message : String(error);
          const cleanupReason = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          throw new Error(`${reason}; member enablement restore also failed: ${cleanupReason}`);
        }
        throw error;
      }
    } catch (error) {
      restoreFileSnapshot(paths.environmentFile, environmentSnapshot);
      throw error;
    }
  });
}

async function activate(paths: ServicePaths, operation: "start" | "stop" | "restart", dependencies: ServiceCommandDependencies, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  requireSystemd(dependencies);
  const installed = readInstalledState(paths);
  if (!installed) throw new Error(`No installed Kontrol service at ${paths.statePath}; run \`kontrol service install\` first.`);
  assertInstalledOwnershipMatchesPaths(paths, installed, operation);
  await withDeploymentLock(paths, operation, async (_lock, deploymentId) => {
    const record = makeRecord(deploymentId, operation, installed, installed);
    writeDeploymentRecord(paths, record);
    const targetName = resolveAggregateTargetName(paths);
    // All three operations address the instance-scoped aggregate target so the
    // complete configured stack — core plus every configured auxiliary unit —
    // starts and stops together, never touching other Kontrol instances.
    if (operation === "stop") {
      systemctl(paths, ["stop", targetName], dependencies);
      const components = readServiceComponents(env);
      await verifyStackStopped(buildLifecycleManifest({ coreServiceName: paths.serviceName, instanceId: resolveInstanceId(paths), components }), dependencies, 15_000, targetName);
    } else {
      // Refuse to (re)start a build that cannot read the live database
      // instead of launching another doomed start loop.
      preflightCandidateAgainstLiveDatabase(paths, installed);
      requireServiceEnvironmentFile(paths);
      const components = readServiceComponents(env);
      const manifest = buildLifecycleManifest({ coreServiceName: paths.serviceName, instanceId: resolveInstanceId(paths), components });
      // Persist every member so a reboot restores the same aggregate stack,
      // then start the target; members are pulled up through Wants.
      const members = manifest.map((c) => c.systemdUnit).filter((unit) => unit !== paths.serviceName);
      if (members.length > 0) systemctl(paths, ["enable", ...members], dependencies);
      if (operation === "start") systemctl(paths, ["enable", "--now", targetName], dependencies);
      else systemctl(paths, ["restart", targetName], dependencies);
      await (dependencies.waitForReady?.(paths, installed) ?? waitForReady(paths, installed));
      verifyAuxiliariesActive(manifest, dependencies);
    }
    updateDeploymentRecord(paths, record, { stage: "commit" });
  });
}

/**
 * Active-state probe for one systemd unit. Injectable for hermetic tests;
 * the default shells to `systemctl --user is-active --quiet`.
 */
function probeUnitActive(unit: string, dependencies: ServiceCommandDependencies): boolean {
  if (dependencies.probeUnitActive) return dependencies.probeUnitActive(unit);
  const result = spawnSync("systemctl", ["--user", "is-active", "--quiet", unit], { stdio: "ignore" });
  return result.status === 0;
}

/** Units that must be quiet after a stack stop: every member plus the target. */
function stackStopScope(manifest: { systemdUnit: string }[], aggregateTargetName = "kontrol.target"): string[] {
  return [...manifest.map((c) => c.systemdUnit), aggregateTargetName];
}

/** Throw when any owned unit survived a stack stop; success means gone. */
/**
 * Bounded stop verification: stopping the target only starts the drain
 * (PartOf units exit asynchronously; the core takes ~0.5s with a live
 * session attached), so poll briefly instead of failing on the first probe
 * while a unit is still deactivating. A unit that never drains still fails.
 */
async function verifyStackStopped(
  manifest: { systemdUnit: string }[],
  dependencies: ServiceCommandDependencies,
  timeoutMs = 15_000,
  aggregateTargetName = "kontrol.target",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let explicitFallbackIssued = false;
  for (;;) {
    const survivors = stackStopScope(manifest, aggregateTargetName).filter((unit) => probeUnitActive(unit, dependencies));
    if (survivors.length === 0) return;
    // On systemd 249, rewriting ExecStart and running daemon-reload before
    // `systemctl stop <target>` can leave an already-running member unit
    // active with "Current command vanished from the unit file". Explicitly
    // stop any surviving member units on real systemd hosts and re-probe.
    if (!explicitFallbackIssued && !dependencies.systemctl && Date.now() >= deadline - Math.floor(timeoutMs * 0.8)) {
      explicitFallbackIssued = true;
      const memberSurvivors = survivors.filter((u) => u !== aggregateTargetName);
      if (memberSurvivors.length > 0) {
        try {
          spawnSync("systemctl", ["--user", "stop", ...memberSurvivors], { stdio: "ignore" });
        } catch {
          // re-probe below
        }
        continue;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`stop did not fully shut down the owned stack; still active: ${survivors.join(", ")}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
}

/**
 * Throw when a required auxiliary failed to reach active state after a
 * stack start. The core itself is verified separately by waitForReady;
 * every other required member must be systemd-active here.
 */
function verifyAuxiliariesActive(
  manifest: { name: string; systemdUnit: string; required: boolean }[],
  dependencies: ServiceCommandDependencies,
): void {
  const missing = manifest
    .filter((c) => c.name !== "core" && c.required && !probeUnitActive(c.systemdUnit, dependencies))
    .map((c) => c.systemdUnit);
  if (missing.length > 0) {
    throw new Error(`required auxiliaries did not reach active state: ${missing.join(", ")}`);
  }
}

/** Full unit-state probe; injectable for hermetic tests. */
function defaultProbeUnit(unit: string): UnitProbeState {
  if (spawnSync("systemctl", ["--user", "is-active", "--quiet", unit], { stdio: "ignore" }).status === 0) return "active";
  if (spawnSync("systemctl", ["--user", "is-failed", "--quiet", unit], { stdio: "ignore" }).status === 0) return "failed";
  const show = spawnSync("systemctl", ["--user", "show", "-p", "LoadState", "--value", unit], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  if (show.status === 0 && String(show.stdout ?? "").trim() === "loaded") return "inactive";
  return "unknown";
}

export type InstalledPortSource = "configured" | "default-missing" | "default-malformed";

export interface InstalledPort {
  port: number;
  source: InstalledPortSource;
  /** Raw PORT assignment when present, for diagnostics (never a secret). */
  raw?: string;
}

export const DEFAULT_SERVICE_PORT = 7676;

/** Default tunnel-client health/admin port (tunnel-client's own default). */
export const DEFAULT_TUNNEL_HEALTH_PORT = 8080;

/**
 * Default bound for the tunnel startup gate: long enough for a slow core
 * (migrations, cold start) while fitting inside systemd's default 90s
 * start timeout so an overrun fails closed instead of hanging the stack.
 */
// TUNNEL_CORE_WAIT_TIMEOUT_MS is imported and re-exported from ./deployment/unit-renderer.js.

/**
 * Readiness probe port from the installed service environment, never from
 * the invoking CLI process environment: the installed unit and the probe
 * must agree on the port or readiness checks the wrong endpoint. The
 * source is reported explicitly so callers never silently treat a
 * malformed or missing PORT as a healthy configured value.
 */
export function describeInstalledPort(paths: ServicePaths): InstalledPort {
  try {
    for (const line of readFileSync(paths.environmentFile, "utf8").split("\n")) {
      const match = line.match(/^\s*(?:export\s+)?PORT\s*=\s*"?([^"\s]+)"?\s*$/);
      if (match) {
        const port = Number(match[1]);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) {
          return { port, source: "configured", raw: match[1] };
        }
        return { port: DEFAULT_SERVICE_PORT, source: "default-malformed", raw: match[1] };
      }
    }
  } catch {
    // Missing/unreadable environment falls back to the default port.
  }
  return { port: DEFAULT_SERVICE_PORT, source: "default-missing" };
}

/** Numeric port for readiness probes; see describeInstalledPort for provenance. */
export function readInstalledPort(paths: ServicePaths): number {
  return describeInstalledPort(paths).port;
}

/**
 * Functional reachability check for one auxiliary component endpoint. A
 * systemd-active unit that accepts no connections is degraded, not ready:
 * this is the independent functional signal behind the aggregate verdict.
 */
function probeComponentEndpoint(_name: string, port: number, timeoutMs = 1500): Promise<{ reachable: boolean; detail?: string }> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port, timeout: timeoutMs });
    socket.once("connect", () => {
      socket.destroy();
      resolve({ reachable: true });
    });
    const fail = (detail: string) => {
      socket.destroy();
      resolve({ reachable: false, detail });
    };
    socket.once("timeout", () => fail("connection timed out"));
    socket.once("error", (error) => fail(error instanceof Error ? error.message : String(error)));
  });
}

export interface CoreReadyWaitOptions {
  /** Directory holding server.identity.json (the core's live identity). */
  stateDir: string;
  /** Installed core HTTP port. */
  port: number;
  /** Expected deployed core build; identity mismatch fails closed when set. */
  expectedBuildId?: string;
  /** Expected artifact path; checked alongside the build id when set. */
  expectedArtifactPath?: string;
  /** Finite bound; never blocks indefinitely. */
  timeoutMs?: number;
  /** Delay between probes. */
  intervalMs?: number;
  /** Per-attempt HTTP timeout. */
  attemptTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Bounded startup gate for the tunnel: waits for the core to answer
 * /core-readyz with HTTP 200 + ok=true and (when expected identity is
 * given) the exact deployed build. Ordering (After=) is not readiness —
 * this is what stops the tunnel's single initial MCP probe from racing a
 * still-starting core. Throws a descriptive error on timeout; never blocks
 * indefinitely.
 */
export async function waitForCoreReady(options: CoreReadyWaitOptions): Promise<void> {
  const timeoutMs = options.timeoutMs ?? TUNNEL_CORE_WAIT_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? 500;
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = `http://127.0.0.1:${options.port}/core-readyz`;
  const deadline = Date.now() + timeoutMs;
  let lastDetail = "no attempts made";
  for (;;) {
    try {
      const response = await fetchImpl(endpoint, { signal: AbortSignal.timeout(options.attemptTimeoutMs ?? 2_000) });
      if (response.ok) {
        const body = await response.json() as { ok?: boolean };
        if (body.ok === true) {
          if (options.expectedBuildId === undefined) return;
          const identity = readJson<{ buildId?: string; artifactPath?: string }>(join(options.stateDir, "server.identity.json"));
          if (identity?.buildId === options.expectedBuildId
            && (options.expectedArtifactPath === undefined || identity.artifactPath === options.expectedArtifactPath)) return;
          lastDetail = `core is ready but live identity ${identity?.buildId ?? "unknown"} does not match expected ${options.expectedBuildId}`;
        } else {
          lastDetail = "core answered but ok !== true";
        }
      } else {
        lastDetail = `core answered HTTP ${response.status}`;
      }
    } catch (error) {
      lastDetail = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() >= deadline) {
      throw new Error(`core was not ready within ${timeoutMs}ms (GET ${endpoint}): ${lastDetail}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalMs));
  }
}

/**
 * Application-level tunnel probe: unlike a TCP connect (process alive) or
 * systemd state, this reports whether the main MCP channel is actually
 * operational. A process-alive tunnel with a disabled channel is the exact
 * failure mode Restart=on-failure cannot see.
 */
export async function probeTunnelChannel(
  healthPort: number,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 2_000,
): Promise<TunnelChannelState> {
  const endpoint = `http://127.0.0.1:${healthPort}/api/status`;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return { reachable: false, detail: error instanceof Error ? error.message : String(error) };
  }
  if (!response.ok) return { reachable: false, detail: `health endpoint answered HTTP ${response.status}` };
  let body: { channels?: Array<{ name?: string; enabled?: boolean; probe_status?: string; probe_error?: string; reason?: string }> };
  try {
    body = await response.json() as typeof body;
  } catch {
    return { reachable: true, operational: false, detail: "health endpoint answered but /api/status is not JSON" };
  }
  const main = Array.isArray(body.channels) ? body.channels.find((channel) => channel?.name === "main") : undefined;
  if (!main) return { reachable: true, operational: false, detail: "no main channel in /api/status" };
  const operational = main.enabled === true && main.probe_status !== "failed";
  const detail = operational
    ? `main channel enabled (probe ${main.probe_status ?? "unknown"})`
    : `main.enabled=${String(main.enabled)} probe_status=${main.probe_status ?? "unknown"}${main.probe_error ? ` probe_error=${main.probe_error.slice(0, 200)}` : ""}${main.reason ? ` reason=${main.reason.slice(0, 200)}` : ""}`;
  return {
    reachable: true,
    operational,
    ...(main.enabled !== undefined ? { mainEnabled: main.enabled } : {}),
    ...(main.probe_status !== undefined ? { probeStatus: main.probe_status } : {}),
    detail,
  };
}

/** Bounded core-readiness check against the installed endpoint + identity. */
async function probeCoreReady(paths: ServicePaths, installed: InstalledServiceState): Promise<boolean> {
  const endpoint = `http://127.0.0.1:${readInstalledPort(paths)}/core-readyz`;
  try {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(2_000) });
    if (!response.ok) return false;
    const body = (await response.json()) as { ok?: boolean };
    if (body.ok !== true) return false;
    const identity = readJson<{ buildId?: string; artifactPath?: string }>(join(paths.stateDir, "server.identity.json"));
    return identity?.buildId === installed.buildId && identity?.artifactPath === installed.artifactPath;
  } catch {
    return false;
  }
}

/**
 * Rebuild the previous component manifest from the unit snapshot so
 * rollback verification checks exactly the units that were restored —
 * even when the candidate added or removed component units.
 */
function manifestFromUnitSnapshot(paths: ServicePaths, unitSnapshot: Map<string, string | null>): { name: string; systemdUnit: string; required: boolean }[] {
  const targetName = resolveAggregateTargetName(paths);
  const specs: { name: string; systemdUnit: string; required: boolean }[] = [{
    name: "core",
    systemdUnit: paths.serviceName,
    required: true,
  }];
  for (const path of unitSnapshot.keys()) {
    if (path === paths.unitPath || path === paths.statePath || unitSnapshot.get(path) === null) continue;
    const base = basename(path);
    if (base === targetName || base === paths.serviceName || !base.endsWith(".service")) continue;
    specs.push({ name: base.replace(/^kontrol-/, "").replace(/\.service$/, ""), systemdUnit: base, required: true });
  }
  return specs;
}

function verifyCandidateForForwardRecovery(input: {
  paths: ServicePaths;
  record: DeploymentRecord;
  upgradeComponents: KontrolServiceComponent[];
  requireMutatedManifests: boolean;
}): { candidate: InstalledServiceState; previous: InstalledServiceState } {
  const candidate = input.record.candidate;
  const previous = input.record.previous;
  if (!candidate || !candidate.buildId || !candidate.artifactPath || !candidate.contentSha256) {
    throw new Error(`Deployment journal ${input.record.deploymentId} has incomplete candidate identity; refusing recovery.`);
  }
  if (!previous || !previous.buildId || !previous.artifactPath || !previous.contentSha256) {
    throw new Error(`Deployment journal ${input.record.deploymentId} has incomplete previous identity; refusing recovery.`);
  }
  if (!existsSync(candidate.artifactPath)) {
    throw new Error(`Candidate artifact directory is missing at ${candidate.artifactPath}; refusing forward recovery.`);
  }
  assertArtifactContent(candidate.artifactPath);
  const verifiedBuild = readServiceBuild(candidate.artifactPath);
  if (
    verifiedBuild.buildId !== candidate.buildId
    || verifiedBuild.contentSha256 !== candidate.contentSha256
    || verifiedBuild.schemaVersion !== candidate.schemaVersion
    || verifiedBuild.maxReadableSchemaVersion !== candidate.maxReadableSchemaVersion
  ) {
    throw new Error(
      `Candidate artifact at ${candidate.artifactPath} does not match journal identity `
      + `(expected build=${candidate.buildId} sha=${candidate.contentSha256} schema=${candidate.schemaVersion}/${candidate.maxReadableSchemaVersion}, `
      + `actual build=${verifiedBuild.buildId} sha=${verifiedBuild.contentSha256} schema=${verifiedBuild.schemaVersion}/${verifiedBuild.maxReadableSchemaVersion})`,
    );
  }
  preflightCandidateAgainstLiveDatabase(input.paths, candidate);
  requireServiceEnvironmentFile(input.paths);

  if (input.requireMutatedManifests) {
    const installed = readInstalledState(input.paths);
    if (!installed) {
      throw new Error(`Installed service manifest ${input.paths.statePath} is missing; refusing forward recovery at stage ${input.record.stage}.`);
    }
    if (
      installed.buildId !== candidate.buildId
      || installed.artifactPath !== candidate.artifactPath
      || installed.contentSha256 !== candidate.contentSha256
    ) {
      throw new Error(
        `Installed service.json (${installed.buildId} at ${installed.artifactPath}) does not match journal candidate (${candidate.buildId} at ${candidate.artifactPath}).`,
      );
    }
    if (!existsSync(input.paths.unitPath)) {
      throw new Error(`Core systemd unit file is missing at ${input.paths.unitPath}; refusing forward recovery.`);
    }
    const coreUnit = readFileSync(input.paths.unitPath, "utf8");
    const expectedCli = join(candidate.artifactPath, "cli.js");
    const expectedBuildEnv = `Environment=${systemdQuote(`KONTROL_EXPECTED_BUILD_ID=${candidate.buildId}`)}`;
    const expectedArtifactEnv = `Environment=${systemdQuote(`KONTROL_ARTIFACT_PATH=${candidate.artifactPath}`)}`;
    if (
      !coreUnit.includes(expectedBuildEnv)
      || !coreUnit.includes(expectedArtifactEnv)
      || !coreUnit.includes(systemdQuote(expectedCli))
    ) {
      throw new Error(
        `Core unit file ${input.paths.unitPath} does not point to candidate build ${candidate.buildId} (${candidate.artifactPath}).`,
      );
    }
    const configRoot = dirname(input.paths.unitPath);
    const targetName = resolveAggregateTargetName(input.paths);
    if (!existsSync(join(configRoot, targetName))) {
      throw new Error(`Aggregate target unit is missing at ${join(configRoot, targetName)}; refusing forward recovery.`);
    }
    for (const component of input.upgradeComponents) {
      const unitPath = join(configRoot, componentServiceName(component.name, resolveInstanceId(input.paths)));
      if (!existsSync(unitPath)) {
        throw new Error(`Configured component unit ${unitPath} is missing; refusing forward recovery.`);
      }
      const unitText = readFileSync(unitPath, "utf8");
      if (
        !unitText.includes(expectedBuildEnv)
        || !unitText.includes(expectedArtifactEnv)
      ) {
        throw new Error(`Component unit ${unitPath} does not match candidate build ${candidate.buildId} (${candidate.artifactPath}).`);
      }
    }
  }

  return { candidate, previous };
}

async function executeRollbackFromCapsule(input: {
  paths: ServicePaths;
  record: DeploymentRecord;
  capsule: LoadedRollbackCapsule;
  nextMembers: string[];
  stopManifest: { name: string; systemdUnit: string; required: boolean }[];
  dependencies: ServiceCommandDependencies;
  causeReason: string;
  recoveryMeta?: DeploymentRecord["recovery"];
}): Promise<DeploymentRecord> {
  const { paths, capsule, dependencies } = input;
  let record = updateDeploymentRecord(paths, input.record, {
    stage: "rollback",
    error: input.causeReason,
    ...(input.recoveryMeta ? { recovery: input.recoveryMeta } : {}),
  });
  const targetName = resolveAggregateTargetName(paths);
  try {
    // Do not touch the live database until systemd confirms that the
    // candidate stack is stopped and no longer owns the runtime lock.
    systemctl(paths, ["stop", targetName], dependencies);
    await verifyStackStopped(input.stopManifest, dependencies, 15_000, targetName);
    const databaseRestore = restoreDeploymentDatabaseBackup({
      stateDir: paths.stateDir,
      deploymentId: record.deploymentId,
      maxReadableSchemaVersion: capsule.previous.maxReadableSchemaVersion,
      expectedOriginalSchemaVersion: capsule.preMutationLiveSchema ?? capsule.previous.schemaVersion,
      preMutationSchemaVersion: capsule.preMutationLiveSchema,
    });
    record = updateDeploymentRecord(paths, record, { databaseRestore });
    restoreUnitFiles(capsule.unitSnapshot, paths.statePath);
    removeUnitsAddedSince(capsule.unitSnapshot, dirname(paths.unitPath), [paths.serviceName, targetName, ...input.nextMembers]);
    restoreFileSnapshot(paths.environmentFile, capsule.environmentSnapshot, 0o600);
    // Restore prior membership and enablement: candidate-added members
    // are disabled, restored members regain their exact prior state.
    // Anything unresolvable is recorded in the journal, never silent.
    const memberRestore = restoreMemberEnablement(
      paths,
      capsule.previousMembers,
      capsule.previousEnablement,
      input.nextMembers,
      dependencies,
    );
    record = updateDeploymentRecord(paths, record, { memberRestore });
    systemctl(paths, ["daemon-reload"], dependencies);
    systemctl(paths, ["enable", "--now", targetName], dependencies);
    await (dependencies.waitForReady?.(paths, capsule.previous) ?? waitForReady(paths, capsule.previous));
    verifyAuxiliariesActive(manifestFromUnitSnapshot(paths, capsule.unitSnapshot), dependencies);
    try { installProductionCliLauncher(paths); } catch { /* best-effort */ }
    record = updateDeploymentRecord(paths, record, { stage: "commit", outcome: "rolled_back" });
    try {
      closeQualificationWindow({
        stateDir: paths.stateDir,
        deploymentId: record.deploymentId,
        reason: "deployment rolled back",
      });
    } catch { /* best-effort: rollback already restored previous generation */ }
    return record;
  } catch (rollbackError) {
    const rollbackReason = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
    updateDeploymentRecord(paths, record, { stage: "rollback_failed", error: `${input.causeReason}; rollback: ${rollbackReason}` });
    throw new Error(`Candidate ${record.candidate?.buildId ?? "unknown"} failed readiness and rollback was not verified: ${rollbackReason}`);
  }
}

/**
 * Deliberately verified legacy rollback path used ONLY when recovering a
 * legacy interrupted deployment that predates durable rollback capsules.
 * Never pretends byte-exact unit/environment rollback exists: verifies the
 * recorded previous release artifact integrity, restores database backup if
 * required, re-renders units for the previous build, verifies exact readiness,
 * and records the legacy limitation explicitly in the journal.
 */
async function executeLegacyRollbackWithoutCapsule(input: {
  paths: ServicePaths;
  record: DeploymentRecord;
  previous: InstalledServiceState;
  stopManifest: { name: string; systemdUnit: string; required: boolean }[];
  dependencies: ServiceCommandDependencies;
  env: NodeJS.ProcessEnv;
  causeReason: string;
  resumedFromStage: DeploymentRecord["stage"];
}): Promise<{ record: DeploymentRecord; limitation: string }> {
  const { paths, previous, dependencies } = input;
  const limitation = "Legacy deployment transaction predates durable rollback capsules; byte-exact prior unit/environment/enablement snapshots were unavailable, so Kontrol executed a verified artifact-reconstructed rollback to the recorded previous release.";
  const recoveryMeta: NonNullable<DeploymentRecord["recovery"]> = {
    recoveredAt: new Date().toISOString(),
    resumedFromStage: input.resumedFromStage,
    legacyWithoutRollbackCapsule: true,
    legacyRollbackUsed: true,
    limitation,
  };
  let record = updateDeploymentRecord(paths, input.record, {
    stage: "rollback",
    error: `${input.causeReason} (${limitation})`,
    recovery: recoveryMeta,
  });
  try {
    if (!existsSync(previous.artifactPath)) {
      throw new Error(`Previous release artifact is missing at ${previous.artifactPath}; cannot execute legacy rollback.`);
    }
    assertArtifactContent(previous.artifactPath);
    const verifiedPrev = readServiceBuild(previous.artifactPath);
    if (verifiedPrev.buildId !== previous.buildId || verifiedPrev.contentSha256 !== previous.contentSha256) {
      throw new Error(`Previous release artifact integrity mismatch at ${previous.artifactPath}.`);
    }
    const targetName = resolveAggregateTargetName(paths);
    systemctl(paths, ["stop", targetName], dependencies);
    await verifyStackStopped(input.stopManifest, dependencies, 15_000, targetName);
    const databaseRestore = restoreDeploymentDatabaseBackup({
      stateDir: paths.stateDir,
      deploymentId: record.deploymentId,
      maxReadableSchemaVersion: previous.maxReadableSchemaVersion,
      expectedOriginalSchemaVersion: previous.schemaVersion,
      preMutationSchemaVersion: previous.schemaVersion,
    });
    record = updateDeploymentRecord(paths, record, { databaseRestore });
    const previousComponents = previous.serviceComponents ?? readServiceComponents(input.env);
    const previousManifest = buildLifecycleManifest({ coreServiceName: paths.serviceName, instanceId: resolveInstanceId(paths), components: previousComponents });
    const previousMembers = previousManifest.map((c) => c.systemdUnit).filter((unit) => unit !== paths.serviceName);
    const candidateMembers = input.stopManifest.map((c) => c.systemdUnit).filter((unit) => unit !== paths.serviceName);
    const addedByCandidate = candidateMembers.filter((unit) => !previousMembers.includes(unit));
    writeUnit(paths, previous, previousComponents, candidateMembers);
    systemctl(paths, ["daemon-reload"], dependencies);
    for (const unit of addedByCandidate) disableManagedUnit(paths, unit, dependencies);
    if (previousMembers.length > 0) systemctl(paths, ["enable", ...previousMembers], dependencies);
    systemctl(paths, ["enable", "--now", targetName], dependencies);
    await (dependencies.waitForReady?.(paths, previous) ?? waitForReady(paths, previous));
    verifyAuxiliariesActive(previousManifest, dependencies);
    try { installProductionCliLauncher(paths); } catch { /* best-effort */ }
    record = updateDeploymentRecord(paths, record, { stage: "commit", outcome: "rolled_back" });
    try {
      closeQualificationWindow({
        stateDir: paths.stateDir,
        deploymentId: record.deploymentId,
        reason: "legacy deployment rolled back",
      });
    } catch { /* best-effort: rollback already restored previous generation */ }
    return { record, limitation };
  } catch (rollbackError) {
    const rollbackReason = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
    updateDeploymentRecord(paths, record, {
      stage: "rollback_failed",
      error: `${input.causeReason}; legacy rollback failed: ${rollbackReason}`,
      recovery: recoveryMeta,
    });
    throw new Error(`Candidate ${record.candidate?.buildId ?? "unknown"} failed readiness and legacy rollback without rollback capsule failed: ${rollbackReason}`);
  }
}

/**
 * Parse a systemd-style EnvironmentFile into a plain key-value map.
 * Used so upgrade-time contract resolution evaluates the target service's
 * effective configuration rather than assuming the caller's shell matches it.
 */
function parseServiceEnvironmentFile(envFilePath?: string): Record<string, string> {
  if (!envFilePath || !existsSync(envFilePath)) return {};
  const result: Record<string, string> = {};
  const lines = readFileSync(envFilePath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line;
    const idx = stripped.indexOf("=");
    if (idx <= 0) continue;
    const key = stripped.slice(0, idx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = stripped.slice(idx + 1).trim();
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/**
 * K-REV-077 / K-REV-078 / K-REV-083: Derive post-upgrade qualification-window
 * required kinds from the target service's effective configuration using the
 * exact same authority chain (`loadConfig` -> `resolveQualificationContext` ->
 * `resolveContractRequiredQualificationKinds`) consumed by the serving Kontrol
 * instance.
 *
 * Precedence matches the generated systemd unit (`EnvironmentFile=...`):
 * - When `envFilePath` exists (real deployment), the target service's
 *   EnvironmentFile is authoritative. Ambient caller `KONTROL_*` variables are
 *   excluded so the upgrade caller's shell cannot silently alter or downgrade
 *   the deployment contract, and no synthetic defaults are substituted for
 *   missing/malformed service configuration.
 * - Explicit `authorizedEnvOverrides` (when provided) overlay the target
 *   service environment intentionally.
 * - Explicit `explicitKinds` may add requirements but may never silently
 *   subtract mandatory requirements from the authorized deployment contract.
 */
export function resolveUpgradeQualificationWindowKinds(
  env: NodeJS.ProcessEnv,
  explicitKinds?: readonly QualificationKind[],
  envFilePath?: string,
  authorizedEnvOverrides?: Record<string, string>,
): QualificationKind[] {
  const serviceEnvFileConfigured = envFilePath !== undefined;
  let effectiveEnv: NodeJS.ProcessEnv;
  if (serviceEnvFileConfigured) {
    if (!envFilePath.trim() || !existsSync(envFilePath)) {
      throw new Error(`Configured service EnvironmentFile is missing: "${envFilePath}".`);
    }
    const fileEnv = parseServiceEnvironmentFile(envFilePath);
    // Preserve only non-KONTROL user-session paths (HOME/XDG_*/PATH) from the
    // systemd manager environment when absent in the EnvironmentFile; never
    // let ambient caller KONTROL_* variables alter the target service contract.
    const managerBase: NodeJS.ProcessEnv = {};
    for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "PATH"] as const) {
      if (env[key] !== undefined) managerBase[key] = env[key];
    }
    effectiveEnv = {
      ...managerBase,
      ...fileEnv,
      ...(authorizedEnvOverrides ?? {}),
    };
  } else {
    const mergedEnv: NodeJS.ProcessEnv = { ...env, ...(authorizedEnvOverrides ?? {}) };
    effectiveEnv = {
      ...mergedEnv,
      ...(mergedEnv.KONTROL_ALLOWED_ROOTS ? {} : { KONTROL_ALLOWED_ROOTS: "/tmp" }),
      ...(mergedEnv.KONTROL_AUTH_MODE
        ? {}
        : { KONTROL_AUTH_MODE: "tunnel", ...(mergedEnv.KONTROL_POLICY_MODE ? {} : { KONTROL_POLICY_MODE: "allow" }) }),
    };
  }
  const effectiveConfig = loadConfig(effectiveEnv);
  const context = resolveQualificationContext({
    serverConfig: effectiveConfig,
    env: effectiveEnv,
  });
  const canonicalKinds = resolveContractRequiredQualificationKinds({
    deploymentProfile: context.deploymentProfile,
    defaultConversationMode: context.defaultConversationMode,
    requiredCapabilities: context.requiredCapabilities,
    requireAgentMessageReceipt: context.requireAgentMessageReceipt,
    requirePersistentReviewLoop: context.requirePersistentReviewLoop,
    requireExternalReviewerRoundTrip: context.requireExternalReviewerRoundTrip,
  }) as QualificationKind[];

  if (!explicitKinds || explicitKinds.length === 0) {
    return canonicalKinds;
  }
  for (const kind of explicitKinds) {
    if (!QUALIFICATION_KINDS.includes(kind)) {
      throw new Error(`Invalid explicit requiredQualificationKinds entry: "${String(kind)}".`);
    }
  }
  const explicitSet = new Set(explicitKinds);
  const omitted = canonicalKinds.filter((kind) => !explicitSet.has(kind));
  if (omitted.length > 0) {
    throw new Error(
      `Refusing explicit requiredQualificationKinds override that omits mandatory deployment contract requirement(s) for profile "${effectiveConfig.deploymentProfile}": ${omitted.join(", ")}.`,
    );
  }
  return [...new Set([...canonicalKinds, ...explicitKinds])];
}

async function upgrade(
  paths: ServicePaths,
  dependencies: ServiceCommandDependencies,
  env: NodeJS.ProcessEnv = process.env,
  options: {
    transactionId?: string;
    qualificationWindow?: {
      confirmationId: string;
      expiresAt: string;
      requiredQualificationKinds?: QualificationWindowPolicy["requiredQualificationKinds"];
      failureDisposition?: QualificationWindowPolicy["failureDisposition"];
    };
  } = {},
): Promise<void> {
  requireSystemd(dependencies);
  assertNotInKontrolServiceCgroup(paths, "upgrade", dependencies);
  const previous = readInstalledState(paths);
  if (!previous) throw new Error(`No installed Kontrol service at ${paths.statePath}; run \`kontrol service install\` first.`);
  await withDeploymentLock(paths, "upgrade", async (_lock, deploymentId) => {
    const build = readServiceBuild(dependencies.currentArtifactPath?.() ?? compiledArtifactPath());
    // Stale-release CLI invariant: reject before snapshots, unit writes or
    // installed-pointer mutation when the executing CLI is not this candidate.
    assertExecutingCliMatchesCandidate(dependencies, build);
    const upgradeComponents = readServiceComponents(env);
    requireTunnelReviewerWiring(upgradeComponents, env);
    // Gates before mutation: a rejected candidate leaves no trace.
    preflightCandidateAgainstLiveDatabase(paths, build);
    assertNoInstanceOwnershipCollision(paths, upgradeComponents, env);
    // Live schema baseline for rollback: the database restore is required
    // only when this deployment itself raised the schema past what it
    // found. An already-newer database (migrated out-of-band) is left
    // untouched — there is nothing this deployment did to undo.
    const preMutationInspection = inspectLiveDatabase(paths.stateDir);
    const preMutationLiveSchema = preMutationInspection.status === "ok" ? preMutationInspection.schemaVersion : undefined;
    // Snapshots before mutation: unit files, installed state, the
    // environment file, and member enablement are durably persisted into a
    // deployment-scoped, integrity-checked rollback capsule before any byte
    // changes so an independent recovery worker can execute the exact same
    // rollback if this worker crashes.
    const targetName = resolveAggregateTargetName(paths);
    const unitSnapshot = snapshotUnitFiles(paths);
    const environmentSnapshot = snapshotFile(paths.environmentFile);
    const previousMembers = previousMemberUnits(unitSnapshot, paths.serviceName, targetName);
    const previousEnablement = snapshotMemberEnablement(previousMembers, dependencies);
    const rollbackCapsuleRef = writeRollbackCapsule({
      paths,
      deploymentId,
      previous,
      preMutationLiveSchema,
      unitSnapshot,
      environmentSnapshot,
      previousMembers,
      previousEnablement,
    });
    const loadedCapsule = loadRollbackCapsule(paths, deploymentId, rollbackCapsuleRef.manifestSha256);
    let candidate: InstalledServiceState;
    try {
      materializeTunnelReviewerSecret(upgradeComponents, env, paths.environmentFile);
      requireServiceEnvironmentFile(paths);
      candidate = {
        ...copyRelease(paths, build),
        deploymentId,
        serviceComponents: upgradeComponents,
        deploymentIdentity: buildDeploymentIdentity(paths, upgradeComponents),
      };
    } catch (error) {
      restoreFileSnapshot(paths.environmentFile, environmentSnapshot, 0o600);
      throw error;
    }
    const manifest = buildLifecycleManifest({ coreServiceName: paths.serviceName, instanceId: resolveInstanceId(paths), components: upgradeComponents });
    const members = manifest.map((c) => c.systemdUnit).filter((unit) => unit !== paths.serviceName);
    const removedMembers = previousMembers.filter((unit) => !members.includes(unit));
    let record: DeploymentRecord = {
      ...makeRecord(deploymentId, "upgrade", previous, candidate),
      rollbackCapsule: rollbackCapsuleRef,
    };
    writeDeploymentRecord(paths, record);
    record = updateDeploymentRecord(paths, record, { stage: "prepared" });
    console.log(`[kontrol] deployment transaction started: ${deploymentId} (${deploymentRecordPath(paths, deploymentId)})`);
    dependencies.onUpgradeCheckpoint?.("after_prepared", { deploymentId });
    try {
      // Reconcile the full configured stack: obsolete members are stopped
      // while systemd still knows them, then added components gain units,
      // removed ones lose their files and enablement, and everything new
      // is enabled persistently before activation.
      stopRemovedMembers(paths, removedMembers, dependencies);
      writeUnit(paths, candidate, upgradeComponents, previousMembers);
      systemctl(paths, ["daemon-reload"], dependencies);
      disableRemovedMembers(paths, removedMembers, dependencies);
      if (members.length > 0) systemctl(paths, ["enable", ...members], dependencies);
      record = updateDeploymentRecord(paths, record, { stage: "stop" });
      systemctl(paths, ["stop", targetName], dependencies);
      await verifyStackStopped(manifest, dependencies, 15_000, targetName);
      // No obsolete managed member may survive: removal ends stopped.
      verifyNoObsoleteSurvivors(removedMembers, dependencies);
      dependencies.onUpgradeCheckpoint?.("after_stop", { deploymentId });
      record = updateDeploymentRecord(paths, record, { stage: "activate" });
      systemctl(paths, ["enable", "--now", targetName], dependencies);
      dependencies.onUpgradeCheckpoint?.("after_activate_before_ready", { deploymentId });
      await (dependencies.waitForReady?.(paths, candidate) ?? waitForReady(paths, candidate));
      verifyAuxiliariesActive(manifest, dependencies);
      dependencies.onUpgradeCheckpoint?.("after_ready_before_commit", { deploymentId });
      // The rollback window ends only after the candidate is ready, the
      // deployment transaction has durably committed, and the live schema
      // still matches it. Rollback authority is preserved through every
      // pre-commit failure path: closing the window before the commit
      // write would leave a failed commit unrecoverable. An unverifiable
      // close fails retentive (backup stays protected), never additive.
      try { installProductionCliLauncher(paths); } catch { /* best-effort */ }
      try { retireStaleTmuxGeneration(paths.stateDir, candidate); } catch { /* best-effort */ }
      updateDeploymentRecord(paths, record, { stage: "commit", outcome: "committed" });
      if (candidate.contentSha256) {
        try {
          writeDeploymentAdmissionEvidence({
            stateDir: paths.stateDir,
            buildId: candidate.buildId,
            contentSha256: candidate.contentSha256,
            executionId: `deploy-${deploymentId}`,
            evidence: {
              deploymentId,
              admittedAt: new Date().toISOString(),
              rollbackCapsuleValidated: true,
            },
          });
        } catch { /* best-effort evidence publication */ }
        const windowOpt = options.qualificationWindow ?? (
          env.KONTROL_QUALIFICATION_WINDOW_CONFIRMATION_ID && env.KONTROL_QUALIFICATION_WINDOW_EXPIRES_AT
            ? {
                confirmationId: env.KONTROL_QUALIFICATION_WINDOW_CONFIRMATION_ID,
                expiresAt: env.KONTROL_QUALIFICATION_WINDOW_EXPIRES_AT,
              }
            : undefined
        );
        if (windowOpt) {
          reconcileQualificationWindow({
            stateDir: paths.stateDir,
            policy: {
              candidateBuildId: candidate.buildId,
              candidateContentSha256: candidate.contentSha256,
              deploymentId,
              requiredQualificationKinds: resolveUpgradeQualificationWindowKinds(
                env,
                windowOpt.requiredQualificationKinds,
                paths.environmentFile,
              ),
              expiresAt: windowOpt.expiresAt,
              failureDisposition: windowOpt.failureDisposition ?? "retain_restricted_pending_operator",
            },
            authorization: {
              operatorConfirmed: true,
              confirmationId: windowOpt.confirmationId,
            },
            reason: `upgrade commit ${deploymentId}`,
            verifyLiveBinding: false,
          });
        }
      }
      try {
        markMigrationRollbackWindowComplete(paths.stateDir, deploymentId);
      } catch {
        // Fail-retain: an unverifiable window keeps its backup protected.
      }
      return;
    } catch (error) {
      if (error instanceof DeploymentCrashInjectionError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      await executeRollbackFromCapsule({
        paths,
        record,
        capsule: loadedCapsule,
        nextMembers: members,
        stopManifest: manifest,
        dependencies,
        causeReason: reason,
      });
      throw new Error(`Candidate ${candidate.buildId} failed readiness; previous build ${previous.buildId} and database were restored (cause: ${reason}).`);
    }
  }, options.transactionId);
}

/**
 * Resume or roll back an interrupted non-terminal deployment transaction from
 * durable state (`deployment.<deploymentId>.json` + rollback capsule if
 * present). Acquires a fresh deployment lock for the SAME deployment ID and
 * never repairs a broken deployment by mutating journal JSON alone.
 */
export async function recoverDeployment(
  paths: ServicePaths,
  deploymentId: string,
  dependencies: ServiceCommandDependencies = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<DeploymentRecoveryResult> {
  requireSystemd(dependencies);
  assertNotInKontrolServiceCgroup(paths, "recover-deployment", dependencies);
  const safeId = safeDeploymentSegment(deploymentId);
  const recordPath = deploymentRecordPath(paths, safeId);
  if (!existsSync(recordPath)) {
    throw new Error(`Deployment transaction journal not found: ${recordPath}`);
  }
  return withDeploymentLock(paths, "recover-deployment", async () => {
    const installedForOwnership = readInstalledState(paths);
    if (installedForOwnership) {
      assertInstalledOwnershipMatchesPaths(paths, installedForOwnership, "recover-deployment");
    }
    const initial = readJson<DeploymentRecord>(recordPath);
    if (!initial || initial.deploymentId !== safeId) {
      throw new Error(`Deployment journal ${recordPath} is unreadable or does not match deployment ID ${safeId}.`);
    }
    if (initial.operation !== "upgrade") {
      throw new Error(`Deployment recovery only supports upgrade transactions (got operation=${initial.operation}).`);
    }
    if (initial.stage === "commit" || initial.stage === "failed" || initial.stage === "rollback_failed") {
      throw new Error(`Deployment ${safeId} is already in terminal stage "${initial.stage}"; refusing recovery.`);
    }

    const resumedFromStage = initial.stage;
    const capsuleManifestExists = existsSync(rollbackCapsuleManifestPath(paths, safeId));
    let capsule: LoadedRollbackCapsule | undefined;
    let legacyWithoutRollbackCapsule = false;
    if (initial.rollbackCapsule || capsuleManifestExists) {
      capsule = loadRollbackCapsule(paths, safeId, initial.rollbackCapsule?.manifestSha256);
    } else {
      legacyWithoutRollbackCapsule = true;
    }

    const upgradeComponents = initial.candidate?.serviceComponents ?? readServiceComponents(env);
    const manifest = buildLifecycleManifest({ coreServiceName: paths.serviceName, instanceId: resolveInstanceId(paths), components: upgradeComponents });
    const members = manifest.map((c) => c.systemdUnit).filter((unit) => unit !== paths.serviceName);
    let record = initial;

    // If the original worker died during rollback, finish rolling back to previous.
    if (resumedFromStage === "rollback") {
      const causeReason = record.error ?? `resumed interrupted rollback for deployment ${safeId}`;
      if (capsule) {
        await executeRollbackFromCapsule({
          paths,
          record,
          capsule,
          nextMembers: members,
          stopManifest: manifest,
          dependencies,
          causeReason,
          recoveryMeta: {
            recoveredAt: new Date().toISOString(),
            resumedFromStage,
            legacyWithoutRollbackCapsule: false,
          },
        });
        return {
          deploymentId: safeId,
          resumedFromStage,
          outcome: "rolled_back",
          activeBuildId: capsule.previous.buildId,
          legacyWithoutRollbackCapsule: false,
          legacyRollbackUsed: false,
        };
      }
      if (!record.previous) {
        throw new Error(`Legacy deployment ${safeId} in rollback stage has no previous build record; manual intervention required.`);
      }
      const legacy = await executeLegacyRollbackWithoutCapsule({
        paths,
        record,
        previous: record.previous,
        stopManifest: manifest,
        dependencies,
        env,
        causeReason,
        resumedFromStage,
      });
      return {
        deploymentId: safeId,
        resumedFromStage,
        outcome: "rolled_back",
        activeBuildId: record.previous.buildId,
        legacyWithoutRollbackCapsule: true,
        legacyRollbackUsed: true,
        limitation: legacy.limitation,
      };
    }

    const requireMutatedManifests = resumedFromStage === "stop" || resumedFromStage === "activate";
    const { candidate, previous } = verifyCandidateForForwardRecovery({
      paths,
      record,
      upgradeComponents,
      requireMutatedManifests,
    });

    const targetName = resolveAggregateTargetName(paths);
    try {
      if (resumedFromStage === "prepare" || resumedFromStage === "prepared") {
        const installed = readInstalledState(paths);
        const alreadyMutatedToCandidate = installed?.buildId === candidate.buildId
          && installed.artifactPath === candidate.artifactPath
          && installed.contentSha256 === candidate.contentSha256;
        const previousMembers = capsule?.previousMembers ?? previousMemberUnits(snapshotUnitFiles(paths), paths.serviceName, targetName);
        const removedMembers = previousMembers.filter((unit) => !members.includes(unit));
        if (!alreadyMutatedToCandidate) {
          stopRemovedMembers(paths, removedMembers, dependencies);
          writeUnit(paths, candidate, upgradeComponents, previousMembers);
          systemctl(paths, ["daemon-reload"], dependencies);
          disableRemovedMembers(paths, removedMembers, dependencies);
          if (members.length > 0) systemctl(paths, ["enable", ...members], dependencies);
        }
        record = updateDeploymentRecord(paths, record, { stage: "stop" });
        systemctl(paths, ["stop", targetName], dependencies);
        await verifyStackStopped(manifest, dependencies, 15_000, targetName);
        verifyNoObsoleteSurvivors(removedMembers, dependencies);
      } else if (resumedFromStage === "stop") {
        // Re-assert stopped stack cleanly (idempotent if already dead).
        systemctl(paths, ["stop", targetName], dependencies);
        await verifyStackStopped(manifest, dependencies, 15_000, targetName);
        if (capsule) {
          const removedMembers = capsule.previousMembers.filter((unit) => !members.includes(unit));
          verifyNoObsoleteSurvivors(removedMembers, dependencies);
        }
      }

      if (record.stage !== "activate") {
        record = updateDeploymentRecord(paths, record, { stage: "activate" });
      }
      // If we crashed after readiness before journal commit, avoid unnecessary restart
      // when candidate core and auxiliaries are already active and ready.
      const alreadyActiveAndReady = resumedFromStage === "activate"
        && probeUnitActive(paths.serviceName, dependencies)
        && (dependencies.waitForReady
          ? await dependencies.waitForReady(paths, candidate).then(() => true, () => false)
          : await probeCoreReady(paths, candidate));
      if (!alreadyActiveAndReady) {
        if (members.length > 0) systemctl(paths, ["enable", ...members], dependencies);
        systemctl(paths, ["enable", "--now", targetName], dependencies);
        await (dependencies.waitForReady?.(paths, candidate) ?? waitForReady(paths, candidate));
      }
      verifyAuxiliariesActive(manifest, dependencies);
      try { installProductionCliLauncher(paths); } catch { /* best-effort */ }
      try { retireStaleTmuxGeneration(paths.stateDir, candidate); } catch { /* best-effort */ }
      updateDeploymentRecord(paths, record, {
        stage: "commit",
        outcome: "committed",
        recovery: {
          recoveredAt: new Date().toISOString(),
          resumedFromStage,
          legacyWithoutRollbackCapsule,
        },
      });
      try {
        markMigrationRollbackWindowComplete(paths.stateDir, safeId);
      } catch {
        // Fail-retain: an unverifiable window keeps its backup protected.
      }
      return {
        deploymentId: safeId,
        resumedFromStage,
        outcome: "committed",
        activeBuildId: candidate.buildId,
        legacyWithoutRollbackCapsule,
        legacyRollbackUsed: false,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (capsule) {
        await executeRollbackFromCapsule({
          paths,
          record,
          capsule,
          nextMembers: members,
          stopManifest: manifest,
          dependencies,
          causeReason: reason,
          recoveryMeta: {
            recoveredAt: new Date().toISOString(),
            resumedFromStage,
            legacyWithoutRollbackCapsule: false,
          },
        });
        return {
          deploymentId: safeId,
          resumedFromStage,
          outcome: "rolled_back",
          activeBuildId: capsule.previous.buildId,
          legacyWithoutRollbackCapsule: false,
          legacyRollbackUsed: false,
        };
      }
      const legacy = await executeLegacyRollbackWithoutCapsule({
        paths,
        record,
        previous,
        stopManifest: manifest,
        dependencies,
        env,
        causeReason: reason,
        resumedFromStage,
      });
      return {
        deploymentId: safeId,
        resumedFromStage,
        outcome: "rolled_back",
        activeBuildId: previous.buildId,
        legacyWithoutRollbackCapsule: true,
        legacyRollbackUsed: true,
        limitation: legacy.limitation,
      };
    }
  }, safeId);
}

async function uninstall(paths: ServicePaths, dependencies: ServiceCommandDependencies): Promise<void> {
  requireSystemd(dependencies);
  await withDeploymentLock(paths, "uninstall", async (_lock, deploymentId) => {
    const installed = readInstalledState(paths);
    if (installed) {
      assertInstalledOwnershipMatchesPaths(paths, installed, "uninstall");
    }
    const targetName = resolveAggregateTargetName(paths);
    const ownedMembers = ownedMemberUnitsFromState(installed, paths.serviceName, resolveInstanceId(paths));
    const record = makeRecord(deploymentId, "uninstall", installed);
    writeDeploymentRecord(paths, record);
    try { systemctl(paths, ["disable", "--now", paths.serviceName], dependencies); } catch { /* already stopped/disabled */ }
    rmSync(paths.unitPath, { force: true });
    // P1.9 & K20 Phase C: drop ONLY THIS instance's owned member units and
    // its instance-scoped grouping target — never scan configRoot for other
    // Kontrol instances' units!
    try {
      systemctl(paths, ["stop", targetName], dependencies);
    } catch { /* target may not exist */ }
    stopRemovedMembers(paths, ownedMembers, dependencies);
    const configRoot = dirname(paths.unitPath);
    rmSync(join(configRoot, targetName), { force: true });
    for (const member of ownedMembers) {
      rmSync(join(configRoot, member), { force: true });
    }
    disableRemovedMembers(paths, ownedMembers, dependencies);
    rmSync(paths.statePath, { force: true });
    systemctl(paths, ["daemon-reload"], dependencies);
    updateDeploymentRecord(paths, record, { stage: "commit" });
  });
}

/**
 * Window and budget for tunnel recovery attempts. Restarts are the only
 * mutation and each one is journaled; once the budget is spent inside the
 * window, recovery refuses to act until an attempt ages out or a healthy
 * probe clears the journal. This bounds the worst case to 3 restarts per
 * 15 minutes no matter how often the command is invoked.
 */
export const TUNNEL_RECOVERY_WINDOW_MS = 15 * 60_000;
export const TUNNEL_RECOVERY_MAX_ATTEMPTS = 3;
export const TUNNEL_RECOVERY_SETTLE_TIMEOUT_MS = 30_000;

export type TunnelRecoverOutcome = "already-operational" | "recovered" | "core-not-ready";

export interface TunnelRecoverResult {
  outcome: TunnelRecoverOutcome;
  reason: string;
  /** Unit that was restarted (only ever the tunnel unit, never the core). */
  restartedUnit?: string;
}

export interface TunnelRecoverOptions {
  /** Bound for the post-restart channel settle wait. */
  settleTimeoutMs?: number;
  /** Post-restart channel poll interval. */
  settleIntervalMs?: number;
  /** Test seam for the tunnel channel probe. */
  probeChannel?: (healthPort: number) => Promise<TunnelChannelState>;
}

interface TunnelRecoveryJournal {
  attempts: string[];
}

function readRecoveryJournal(stateDir: string): TunnelRecoveryJournal {
  const journal = readJson<TunnelRecoveryJournal>(join(stateDir, "tunnel-recovery.json"));
  if (!journal || !Array.isArray(journal.attempts)) return { attempts: [] };
  const cutoff = Date.now() - TUNNEL_RECOVERY_WINDOW_MS;
  return { attempts: journal.attempts.filter((stamp) => Number.isFinite(Date.parse(stamp)) && Date.parse(stamp) >= cutoff) };
}

/**
 * Bounded tunnel-channel recovery through the deployment lock. Restarts only
 * the tunnel unit — never the core, never any adapter — and only when the
 * core is independently READY (restarting the tunnel while the core is down
 * cannot help and would burn the budget). Concurrent invocations serialize
 * on the deployment lock; a live holder fails the second caller closed
 * instead of stacking a second restart. Unit files, the environment file,
 * and credentials are never rewritten by this path, so reviewer
 * authorization structurally survives recovery.
 */
export async function recoverTunnel(
  paths: ServicePaths,
  dependencies: ServiceCommandDependencies,
  env: NodeJS.ProcessEnv = process.env,
  options: TunnelRecoverOptions = {},
): Promise<TunnelRecoverResult> {
  return withDeploymentLock(paths, "recover-tunnel", async (_lock, deploymentId) => {
    const installed = readInstalledState(paths);
    if (!installed) throw new Error("No installed Kontrol service; run `kontrol service install` first.");
    assertInstalledOwnershipMatchesPaths(paths, installed, "recover-tunnel");
    const record = makeRecord(deploymentId, "recover-tunnel", installed);
    writeDeploymentRecord(paths, record);
    try {
      const tunnels = readServiceComponents(env).filter((component) => component.kind === "tunnel");
      if (tunnels.length === 0) {
        const result = { outcome: "already-operational", reason: "no tunnel component configured; nothing to recover" } as const;
        updateDeploymentRecord(paths, record, { stage: "commit" });
        return result;
      }
      if (tunnels.length > 1) {
        throw new Error(`refusing tunnel recovery with ${tunnels.length} tunnel components configured (${tunnels.map((t) => t.name).join(", ")}); disambiguate first`);
      }
      const tunnel = tunnels[0]!;
      const tunnelUnit = componentServiceName(tunnel.name, resolveInstanceId(paths));
      const healthPort = tunnel.port ?? DEFAULT_TUNNEL_HEALTH_PORT;
      if (!(await probeCoreReady(paths, installed))) {
        const result = {
          outcome: "core-not-ready",
          reason: "core is not ready with the exact installed identity; tunnel left untouched (restarting it cannot help while the core is down)",
        } as const;
        updateDeploymentRecord(paths, record, { stage: "commit" });
        return result;
      }
      const probeChannel = options.probeChannel ?? ((port: number) => probeTunnelChannel(port));
      if ((await probeChannel(healthPort)).operational === true) {
        writeJsonAtomic(join(paths.stateDir, "tunnel-recovery.json"), { attempts: [] } satisfies TunnelRecoveryJournal);
        const result = { outcome: "already-operational", reason: `tunnel MCP channel is operational on 127.0.0.1:${healthPort}` } as const;
        updateDeploymentRecord(paths, record, { stage: "commit" });
        return result;
      }
      const journal = readRecoveryJournal(paths.stateDir);
      if (journal.attempts.length >= TUNNEL_RECOVERY_MAX_ATTEMPTS) {
        throw new Error(
          `tunnel recovery budget exhausted (${journal.attempts.length} attempts within ${TUNNEL_RECOVERY_WINDOW_MS / 60_000} minutes); `
          + "investigate the tunnel and core logs instead of restarting again",
        );
      }
      // The only mutation on this path: restart the single tunnel unit.
      // systemd guarantees at most one instance; the core and all adapters
      // are never addressed here.
      systemctl(paths, ["restart", tunnelUnit], dependencies);
      const settleTimeoutMs = options.settleTimeoutMs ?? TUNNEL_RECOVERY_SETTLE_TIMEOUT_MS;
      const settleIntervalMs = options.settleIntervalMs ?? 1_000;
      const deadline = Date.now() + settleTimeoutMs;
      let lastDetail = "no post-restart probe completed";
      for (;;) {
        const state = await probeChannel(healthPort);
        if (state.operational === true) {
          writeJsonAtomic(join(paths.stateDir, "tunnel-recovery.json"), { attempts: [] } satisfies TunnelRecoveryJournal);
          const result = {
            outcome: "recovered",
            reason: `tunnel unit restarted and MCP channel is operational on 127.0.0.1:${healthPort}`,
            restartedUnit: tunnelUnit,
          } as const;
          updateDeploymentRecord(paths, record, { stage: "commit" });
          return result;
        }
        lastDetail = state.detail ?? "channel not operational";
        if (Date.now() >= deadline) break;
        await new Promise((resolvePromise) => setTimeout(resolvePromise, settleIntervalMs));
      }
      writeJsonAtomic(
        join(paths.stateDir, "tunnel-recovery.json"),
        { attempts: [...journal.attempts, new Date().toISOString()] } satisfies TunnelRecoveryJournal,
      );
      throw new Error(`tunnel unit restarted but MCP channel is still not operational: ${lastDetail}`);
    } catch (error) {
      updateDeploymentRecord(paths, record, {
        stage: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  });
}

/**
 * Authoritative aggregate verdict over the installed systemd stack. Unlike
 * raw `systemctl status` text, this binds the installed build, the live
 * process identity, the live database schema, and every required component
 * into one verdict: READY, RUNNING, DEGRADED, BLOCKED, or STOPPED.
 */
async function runStatus(paths: ServicePaths, dependencies: ServiceCommandDependencies, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const installed = readInstalledState(paths);
  if (!installed) throw new Error(`No installed Kontrol service at ${paths.statePath}; run \`kontrol service install\` first.`);
  // Unresolvable component configuration is a verdict, not a crash: the
  // stack cannot be READY when its own membership is unknown.
  let components: KontrolServiceComponent[];
  try {
    components = readServiceComponents(env);
  } catch (error) {
    console.log([
      `kontrol service status: BLOCKED`,
      `backend: systemd`,
      `installed: build ${installed.buildId} (schema ${installed.schemaVersion}, max readable ${installed.maxReadableSchemaVersion}, content ${installed.contentSha256})`,
      `reasons:`,
      `  - configured components cannot be resolved: ${error instanceof Error ? error.message : String(error)}`,
    ].join("\n"));
    return;
  }
  const manifest = buildLifecycleManifest({ coreServiceName: paths.serviceName, instanceId: resolveInstanceId(paths), components });
  const probe = dependencies.probeUnit ?? defaultProbeUnit;
  const states = new Map(manifest.map((c) => [c.name, probe(c.systemdUnit)]));
  const inspection = inspectLiveDatabase(paths.stateDir);
  const liveIdentity = readJson<{ buildId?: string; artifactPath?: string; generationId?: string }>(
    join(paths.stateDir, "server.identity.json"),
  );
  const coreReady = await probeCoreReady(paths, installed);
  const permanentFailures: string[] = [];
  if (inspection.status === "unreadable") {
    // An existing but uninspectable database blocks any compatibility
    // claim: the gate cannot be skipped, so the stack cannot be READY.
    permanentFailures.push(`live database cannot be inspected: ${inspection.reason}`);
  } else if (inspection.status === "ok" && inspection.schemaVersion > installed.maxReadableSchemaVersion) {
    permanentFailures.push(
      `installed build ${installed.buildId} cannot read live database schema ${inspection.schemaVersion} (max ${installed.maxReadableSchemaVersion}); upgrade to a compatible candidate instead of restarting`,
    );
  }
  const portDesc = describeInstalledPort(paths);
  const portNote = portDesc.source === "configured"
    ? `readiness port ${portDesc.port} (installed environment)`
    : portDesc.source === "default-missing"
      ? `readiness port ${portDesc.port} (default; no PORT in installed environment)`
      : `readiness port ${portDesc.port} (default; installed PORT=${JSON.stringify(portDesc.raw ?? "")} is malformed)`;
  // Entries bind systemd state with independent functional readiness: a
  // systemd-active tunnel/adapter that accepts no connections counts as
  // failed, so the aggregator degrades instead of reporting READY on a
  // unit that merely exists. Qualification is evidence-explicit: a TCP
  // connection proves transport liveness, not application protocol
  // readiness, and components without a port are systemd-state only.
  // Neither is silently represented as fully protocol-qualified.
  const entries: ComponentLiveness[] = [];
  const qualification = new Map<string, string>();
  for (const c of manifest) {
    const state = states.get(c.name) ?? "unknown";
    let failed = state === "failed";
    let detail = state === "failed" || state === "unknown" ? `systemd reports ${state}` : undefined;
    if (c.name !== "core" && state === "active" && c.kind === "tunnel") {
      // Tunnel components get the application-level channel probe: a
      // process-alive tunnel with a disabled MCP channel is degraded, not
      // ready. TCP reachability alone cannot see that failure mode.
      const healthPort = c.port ?? DEFAULT_TUNNEL_HEALTH_PORT;
      const channel = dependencies.probeTunnelChannel
        ? await dependencies.probeTunnelChannel(healthPort)
        : await probeTunnelChannel(healthPort);
      if (channel.operational === true) {
        qualification.set(c.name, `tunnel MCP channel operational (127.0.0.1:${healthPort})`);
      } else {
        failed = true;
        detail = `tunnel process alive but MCP channel not operational on 127.0.0.1:${healthPort} (${channel.detail ?? "no detail"})`;
      }
    } else if (c.name !== "core" && state === "active" && c.port !== undefined) {
      const endpoint = dependencies.probeComponentEndpoint
        ? await dependencies.probeComponentEndpoint(c.systemdUnit, c.port)
        : await probeComponentEndpoint(c.systemdUnit, c.port);
      if (!endpoint.reachable) {
        failed = true;
        detail = `systemd-active but not reachable on 127.0.0.1:${c.port} (${endpoint.detail ?? "no detail"})`;
      } else if (c.kind === "adapter" && !dependencies.probeComponentEndpoint) {
        try {
          const healthRes = await fetch(`http://127.0.0.1:${c.port}/health`, { signal: AbortSignal.timeout(1_500) });
          const healthBody = await healthRes.json().catch(() => ({})) as { ready?: boolean; buildId?: string; generationId?: string };
          const reportedBuild = typeof healthBody.buildId === "string" ? healthBody.buildId : undefined;
          if (!healthRes.ok || healthBody.ready !== true) {
            failed = true;
            detail = `adapter /health on 127.0.0.1:${c.port} reported not ready (HTTP ${healthRes.status})`;
          } else if (reportedBuild && reportedBuild !== installed.buildId) {
            failed = true;
            detail = `cross-generation drift: adapter build ${reportedBuild} != installed core build ${installed.buildId}`;
          } else {
            qualification.set(
              c.name,
              `adapter /health READY on 127.0.0.1:${c.port}${reportedBuild ? ` (build ${reportedBuild})` : ""}`,
            );
          }
        } catch (err) {
          failed = true;
          detail = `adapter /health probe failed on 127.0.0.1:${c.port}: ${err instanceof Error ? err.message : String(err)}`;
        }
      } else {
        qualification.set(c.name, `endpoint 127.0.0.1:${c.port} reachable (TCP transport only; application protocol not verified)`);
      }
    } else if (c.name !== "core" && state === "active" && c.port === undefined) {
      qualification.set(c.name, "systemd state only; no functional probe configured");
    }
    entries.push({
      name: c.name,
      required: c.required,
      active: state === "active",
      failed,
      ...(detail !== undefined ? { detail } : {}),
    });
  }
  const aggregated = aggregateLifecycleStatus({ components: entries, coreReady, permanentFailures });
  // A malformed PORT means the readiness probe may have checked the wrong
  // endpoint: never report READY on that basis, surface it instead.
  const verdict = aggregated.verdict === "READY" && portDesc.source === "default-malformed" ? "DEGRADED" : aggregated.verdict;
  const reasons = verdict !== aggregated.verdict
    ? [...aggregated.reasons, `installed PORT is malformed; readiness probed the default port and cannot vouch for the configured endpoint`]
    : aggregated.reasons;
  const lines = [
    `kontrol service status: ${verdict}`,
    `backend: systemd`,
    `installed: build ${installed.buildId} (schema ${installed.schemaVersion}, max readable ${installed.maxReadableSchemaVersion}, content ${installed.contentSha256})`,
    liveIdentity?.buildId
      ? `live: build ${liveIdentity.buildId}${liveIdentity.buildId === installed.buildId ? "" : ` (DRIFT: installed is ${installed.buildId})`}`
      : `live: no live core identity observed`,
    `database schema: ${inspection.status === "ok" ? inspection.schemaVersion : inspection.status === "absent" ? "absent (fresh)" : `unreadable`}`,
    portNote,
    `components:`,
    ...manifest.map((c) => {
      const state = states.get(c.name) ?? "unknown";
      const note = qualification.get(c.name);
      return `  ${c.name} (${c.systemdUnit}): ${state}${note ? `, ${note}` : ""}`;
    }),
    `reasons:`,
    ...reasons.map((reason) => `  - ${reason}`),
  ];
  console.log(lines.join("\n"));
}

export async function runServiceCommand(args: string[], env: NodeJS.ProcessEnv = process.env, dependencies: ServiceCommandDependencies = {}): Promise<void> {
  const [command] = args;
  const paths = servicePaths(env);
  if (command === "adopt-state") {
    // Explicit legacy-state adoption (historical 2686c25d): binds
    // state-owner.json to the canonical production directory with a
    // verified backup + migration ledger. Required before the ownership
    // fence will open a pre-existing production database.
    const { adoptLegacyProductionState } = await import("./state-adoption.js");
    const { canonicalProductionDirectory } = await import("./state-directory.js");
    const flagValue = (name: string): string | undefined => {
      const index = args.indexOf(name);
      return index === -1 ? undefined : args[index + 1];
    };
    const confirmedStateDir = flagValue("--confirm-state-dir");
    const confirmedSchemaVersion = Number(flagValue("--confirm-schema-version"));
    const canonicalDir = canonicalProductionDirectory(env);
    if (!confirmedStateDir || !Number.isInteger(confirmedSchemaVersion)) {
      throw new Error("Usage: kontrol service adopt-state --confirm-state-dir <canonical production dir> --confirm-schema-version <N>");
    }
    const result = await adoptLegacyProductionState({
      stateDir: canonicalDir,
      confirmedStateDir,
      confirmedSchemaVersion,
      canonicalProductionStateDir: canonicalDir,
    });
    console.log(JSON.stringify(result));
    return;
  }
  if (command === "unit" || command === "--print-unit") {
    const build = readServiceBuild(dependencies.currentArtifactPath?.() ?? compiledArtifactPath());
    const state = readInstalledState(paths) ?? {
      ...build,
      serviceName: paths.serviceName,
      deploymentId: `systemd-preview-${build.buildId}`,
      installedAt: new Date().toISOString(),
    };
    const components = readServiceComponents(env);
    requireTunnelReviewerWiring(components, env);
    const unit = renderUserServiceUnit({ ...state, stateDir: paths.stateDir, environmentFile: paths.environmentFile, workingDirectory: paths.dataRoot });
    const manifest = buildLifecycleManifest({ coreServiceName: paths.serviceName, instanceId: resolveInstanceId(paths), components });
    const instanceId = resolveInstanceId(paths);
    const targetName = resolveAggregateTargetName(paths);
    const targetMemberUnits = manifest.filter((c) => c.name !== "core").map((c) => c.systemdUnit);
    if (args.includes("--json")) {
      console.log(JSON.stringify({
        paths,
        build,
        unit,
        target: renderKontrolTargetUnit(targetMemberUnits, paths.serviceName),
        components: components.map((component) => ({
          name: component.name,
          kind: component.kind,
          unit: componentServiceName(component.name, instanceId),
          unitText: renderServiceComponentUnit(component, {
            artifactPath: state.artifactPath,
            buildId: state.buildId,
            environmentFile: paths.environmentFile,
            workingDirectory: paths.dataRoot,
            coreServiceName: paths.serviceName,
            aggregateTargetName: targetName,
            instanceId,
          }),
        })),
      }));
    } else {
      process.stdout.write(unit);
      for (const component of components) {
        process.stdout.write(renderServiceComponentUnit(component, {
          artifactPath: state.artifactPath,
          buildId: state.buildId,
          environmentFile: paths.environmentFile,
          workingDirectory: paths.dataRoot,
          coreServiceName: paths.serviceName,
          aggregateTargetName: targetName,
          instanceId,
        }));
      }
      process.stdout.write(renderKontrolTargetUnit(targetMemberUnits, paths.serviceName));
    }
    return;
  }
  if (command === "wait-core-ready") {
    const timeoutFlag = args.indexOf("--timeout-ms");
    const timeoutMs = timeoutFlag === -1 ? TUNNEL_CORE_WAIT_TIMEOUT_MS : Number(args[timeoutFlag + 1]);
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error("Usage: kontrol service wait-core-ready [--timeout-ms N] [--expected-build-id ID] [--artifact-path PATH] [--port N] [--state-dir DIR]");
    const flagValue = (name: string): string | undefined => {
      const index = args.indexOf(name);
      return index === -1 ? undefined : args[index + 1];
    };
    const expectedBuildId = flagValue("--expected-build-id") ?? env.KONTROL_EXPECTED_BUILD_ID;
    const expectedArtifactPath = flagValue("--artifact-path") ?? env.KONTROL_ARTIFACT_PATH;
    const portFlag = flagValue("--port");
    const stateDirFlag = flagValue("--state-dir");
    const explicitPort = portFlag !== undefined ? Number(portFlag) : (env.PORT ? Number(env.PORT) : undefined);
    if (explicitPort !== undefined && (!Number.isInteger(explicitPort) || explicitPort <= 0 || explicitPort > 65535)) {
      throw new Error("Usage: kontrol service wait-core-ready [--port N] (1-65535)");
    }
    // Backend-aware: tmux launcher passes the exact candidate identity as
    // flags; the systemd path (no explicit flags) keeps the installed-service
    // behavior. Classify on flags only: component units export
    // KONTROL_EXPECTED_BUILD_ID in their environment, which must not be
    // mistaken for a tmux candidate identity (that misclassification made
    // the tunnel gate demand --artifact-path and fail every systemd start).
    const tmuxIdentity = flagValue("--expected-build-id") !== undefined || flagValue("--artifact-path") !== undefined || portFlag !== undefined || stateDirFlag !== undefined;
    if (tmuxIdentity) {
      if (!expectedBuildId || !expectedArtifactPath) {
        throw new Error("wait-core-ready with explicit identity requires --expected-build-id and --artifact-path (tmux candidate identity)");
      }
      const stateDir = stateDirFlag ?? env.KONTROL_STATE_DIR ?? paths.stateDir;
      const port = explicitPort ?? readInstalledPort(paths);
      await waitForCoreReady({
        stateDir,
        port,
        expectedBuildId,
        expectedArtifactPath,
        timeoutMs,
      });
      console.log(`core ready: build ${expectedBuildId} (tmux candidate)`);
      return;
    }
    const installed = readInstalledState(paths);
    if (!installed) throw new Error("No installed Kontrol service; run `kontrol service install` first.");
    await waitForCoreReady({
      stateDir: paths.stateDir,
      port: readInstalledPort(paths),
      expectedBuildId: installed.buildId,
      expectedArtifactPath: installed.artifactPath,
      timeoutMs,
    });
    console.log(`core ready: build ${installed.buildId}`);
    return;
  }
  if (command === "transaction") {
    const jsonFlag = args.includes("--json");
    const txId = args.slice(1).find((a) => !a.startsWith("--"));
    const tx = inspectDeploymentTransaction(paths, txId);
    if (jsonFlag) {
      console.log(JSON.stringify(tx, null, 2));
    } else {
      console.log(`deployment transaction: ${tx.deploymentId ?? "none"}`);
      console.log(`status:                 ${tx.status}`);
      if (tx.operation) console.log(`operation:              ${tx.operation}`);
      if (tx.stage) console.log(`stage:                  ${tx.stage}`);
      if (tx.installedBuildId) console.log(`installed build:        ${tx.installedBuildId}`);
      if (tx.liveBuildId) console.log(`live build:             ${tx.liveBuildId}`);
      console.log(`detail:                 ${tx.detail}`);
    }
    if (tx.status === "rollback_failed" || tx.status === "failed" || tx.status === "unknown") {
      process.exitCode = 1;
    }
    return;
  }
  if (command === "upgrade") {
    const detach = args.includes("--detach");
    const txIdx = args.indexOf("--transaction-id");
    const transactionId = txIdx >= 0 ? args[txIdx + 1] : undefined;
    if (detach) {
      requireSystemd(dependencies);
      const txId = transactionId || `systemd-upgrade-${Date.now()}-${process.pid}-${randomUUID()}`;
      const cliEntry = join(dependencies.currentArtifactPath?.() ?? compiledArtifactPath(), "cli.js");
      const launched = launchExternalDeploymentWorker({
        paths,
        deploymentId: txId,
        operation: "upgrade",
        cliEntry,
        workerArgs: ["upgrade", "--transaction-id", txId, "--deployment-worker"],
        env,
        dependencies,
      });
      const recordPath = deploymentRecordPath(paths, txId);
      if (!dependencies.launchDeploymentWorker) {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && !existsSync(recordPath)) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      console.log(JSON.stringify({
        deploymentId: txId,
        unitName: launched.unitName,
        recordPath,
        detached: true,
        externalSystemdUnit: true,
        recordCreated: existsSync(recordPath),
        reconcileCommand: `kontrol service transaction ${txId} --json`,
      }, null, 2));
      return;
    }
    return upgrade(paths, dependencies, env, { transactionId });
  }
  if (command === "recover-deployment") {
    const detach = args.includes("--detach");
    const jsonFlag = args.includes("--json");
    const txId = args.slice(1).find((a) => !a.startsWith("--"));
    if (!txId) {
      throw new Error("Usage: kontrol service recover-deployment <deploymentId> [--detach] [--json]");
    }
    const safeId = safeDeploymentSegment(txId);
    if (detach) {
      requireSystemd(dependencies);
      const cliEntry = join(dependencies.currentArtifactPath?.() ?? compiledArtifactPath(), "cli.js");
      const launched = launchExternalDeploymentWorker({
        paths,
        deploymentId: safeId,
        operation: "recover-deployment",
        cliEntry,
        workerArgs: ["recover-deployment", safeId, "--deployment-worker"],
        env,
        dependencies,
      });
      console.log(JSON.stringify({
        deploymentId: safeId,
        unitName: launched.unitName,
        recordPath: deploymentRecordPath(paths, safeId),
        detached: true,
        externalSystemdUnit: true,
        reconcileCommand: `kontrol service transaction ${safeId} --json`,
      }, null, 2));
      return;
    }
    const result = await recoverDeployment(paths, safeId, dependencies, env);
    if (jsonFlag) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`deployment recovery:    ${result.deploymentId}`);
      console.log(`resumed from stage:     ${result.resumedFromStage}`);
      console.log(`outcome:                ${result.outcome}`);
      console.log(`active build:           ${result.activeBuildId}`);
      console.log(`rollback capsule:       ${result.legacyWithoutRollbackCapsule ? "absent (legacy transaction)" : "verified"}`);
      if (result.limitation) console.log(`limitation:             ${result.limitation}`);
    }
    return;
  }
  if (command === "recover-tunnel") {
    if (args.length > 1) throw new Error("Usage: kontrol service recover-tunnel");
    requireSystemd(dependencies);
    const result = await recoverTunnel(paths, dependencies, env);
    console.log([`tunnel recovery: ${result.outcome}`, `reason: ${result.reason}`].join("\n"));
    return;
  }
  if (args.length > 1) throw new Error(`Usage: kontrol service ${command ?? "install|start|stop|restart|upgrade|recover-deployment|transaction|status|logs|uninstall|wait-core-ready|recover-tunnel"}`);
  if (command === "install") return install(paths, dependencies, env);
  if (command === "start") return activate(paths, "start", dependencies, env);
  if (command === "stop") return activate(paths, "stop", dependencies, env);
  if (command === "restart") return activate(paths, "restart", dependencies, env);
  if (command === "uninstall") return uninstall(paths, dependencies);
  if (command === "status") {
    requireSystemd(dependencies);
    await runStatus(paths, dependencies, env);
    // Existing systemd detail passthrough: the authoritative verdict above
    // never relies on systemd activity text alone, but operators still get
    // the raw unit state for diagnosis. Best-effort: a missing or dead unit
    // must not turn a reported verdict into a thrown error.
    try {
      systemctl(paths, ["--no-pager", "status", paths.serviceName], dependencies);
      // P1.9: configured auxiliary units are part of the production surface.
      const components = readServiceComponents(env);
      if (components.length > 0) {
        const instanceId = resolveInstanceId(paths);
        systemctl(paths, ["--no-pager", "status", resolveAggregateTargetName(paths), ...components.map((c) => componentServiceName(c.name, instanceId))], dependencies);
      }
    } catch (error) {
      console.error(`note: systemd detail unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    return;
  }
  if (command === "logs") {
    requireSystemd(dependencies);
    // Aggregate the core plus every configured auxiliary unit so one
    // command covers the whole stack instead of only the core journal.
    const components = readServiceComponents(env);
    const instanceId = resolveInstanceId(paths);
    const units = [paths.serviceName, ...components.map((c) => componentServiceName(c.name, instanceId))];
    const journalArgs = ["--user", "--no-pager", "-f"];
    for (const unit of units) journalArgs.push("-u", unit);
    const result = spawnSync("journalctl", journalArgs, { stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`journalctl --user -f -u ${units.join(" -u ")} failed with status ${result.status ?? "unknown"}`);
    return;
  }
  throw new Error("Usage: kontrol service unit|install|start|stop|restart|upgrade|recover-deployment|transaction|status|logs|uninstall|wait-core-ready|recover-tunnel");
}
