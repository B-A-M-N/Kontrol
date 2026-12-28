/**
 * Durable, integrity-checked deployment rollback capsule store.
 *
 * Extracted from `src/service.ts` as a bounded collaborator injected into the
 * single `DeploymentTransaction` coordinator. Persists pre-mutation unit files,
 * mode-0600 environment backups (never copied into manifest.json), member
 * enablement, previous build identity, and schema baseline before any mutation.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { InstalledServiceState, ServicePaths } from "./types.js";

export interface RollbackCapsuleReference {
  version: 1;
  dir: string;
  manifestPath: string;
  manifestSha256: string;
}

export interface RollbackCapsuleFileEntry {
  targetPath: string;
  backupRelPath?: string;
  present: boolean;
  sha256?: string;
  mode: number;
}

export interface RollbackCapsuleManifest {
  version: 1;
  deploymentId: string;
  createdAt: string;
  serviceName: string;
  unitDir: string;
  unitPath: string;
  statePath: string;
  environmentFilePath: string;
  previous: InstalledServiceState;
  preMutationLiveSchema?: number;
  previousMembers: string[];
  previousEnablement: Record<string, boolean | null>;
  files: RollbackCapsuleFileEntry[];
  environment: RollbackCapsuleFileEntry;
}

export interface LoadedRollbackCapsule {
  manifest: RollbackCapsuleManifest;
  unitSnapshot: Map<string, string | null>;
  environmentSnapshot: string | null;
  previousMembers: string[];
  previousEnablement: Map<string, boolean | null>;
  previous: InstalledServiceState;
  preMutationLiveSchema?: number;
}

export function sha256Text(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function writeFileAtomic(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(temporary, content, { mode });
    chmodSync(temporary, mode);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function safeDeploymentSegment(deploymentId: string): string {
  const trimmed = deploymentId.trim();
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(trimmed)) {
    throw new Error(`Invalid deployment ID: ${JSON.stringify(deploymentId)}`);
  }
  return trimmed;
}

export function rollbackCapsuleDir(paths: ServicePaths, deploymentId: string): string {
  return join(paths.stateDir, "deployments", safeDeploymentSegment(deploymentId), "rollback");
}

export function rollbackCapsuleManifestPath(paths: ServicePaths, deploymentId: string): string {
  return join(rollbackCapsuleDir(paths, deploymentId), "manifest.json");
}

export function writeRollbackCapsule(input: {
  paths: ServicePaths;
  deploymentId: string;
  previous: InstalledServiceState;
  preMutationLiveSchema?: number;
  unitSnapshot: Map<string, string | null>;
  environmentSnapshot: string | null;
  previousMembers: string[];
  previousEnablement: Map<string, boolean | null>;
}): RollbackCapsuleReference {
  const dir = rollbackCapsuleDir(input.paths, input.deploymentId);
  const filesDir = join(dir, "files");
  mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  chmodSync(filesDir, 0o700);

  const files: RollbackCapsuleFileEntry[] = [];
  let index = 0;
  for (const [targetPath, content] of [...input.unitSnapshot.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const isState = targetPath === input.paths.statePath;
    const mode = isState ? 0o600 : 0o644;
    if (content === null) {
      files.push({ targetPath, present: false, mode });
      continue;
    }
    const baseName = (targetPath.split("/").at(-1) ?? `file-${index}`).replace(/[^A-Za-z0-9._-]/g, "_");
    const backupRelPath = join("files", `${String(index).padStart(3, "0")}-${baseName}.bak`);
    writeFileAtomic(join(dir, backupRelPath), content, mode);
    files.push({
      targetPath,
      backupRelPath,
      present: true,
      sha256: sha256Text(content),
      mode,
    });
    index += 1;
  }

  let environmentEntry: RollbackCapsuleFileEntry;
  if (input.environmentSnapshot === null) {
    environmentEntry = {
      targetPath: input.paths.environmentFile,
      present: false,
      mode: 0o600,
    };
  } else {
    const backupRelPath = join("files", "environment.bak");
    const backupFullPath = join(dir, backupRelPath);
    writeFileAtomic(backupFullPath, input.environmentSnapshot, 0o600);
    environmentEntry = {
      targetPath: input.paths.environmentFile,
      backupRelPath,
      present: true,
      sha256: sha256Text(input.environmentSnapshot),
      mode: 0o600,
    };
  }

  const enablementRecord: Record<string, boolean | null> = {};
  for (const unit of [...input.previousMembers].sort()) {
    enablementRecord[unit] = input.previousEnablement.get(unit) ?? null;
  }

  const manifest: RollbackCapsuleManifest = {
    version: 1,
    deploymentId: input.deploymentId,
    createdAt: new Date().toISOString(),
    serviceName: input.paths.serviceName,
    unitDir: dirname(input.paths.unitPath),
    unitPath: input.paths.unitPath,
    statePath: input.paths.statePath,
    environmentFilePath: input.paths.environmentFile,
    previous: input.previous,
    ...(input.preMutationLiveSchema !== undefined ? { preMutationLiveSchema: input.preMutationLiveSchema } : {}),
    previousMembers: [...input.previousMembers].sort(),
    previousEnablement: enablementRecord,
    files,
    environment: environmentEntry,
  };

  const manifestPath = rollbackCapsuleManifestPath(input.paths, input.deploymentId);
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileAtomic(manifestPath, manifestText, 0o600);
  return {
    version: 1,
    dir,
    manifestPath,
    manifestSha256: sha256Text(manifestText),
  };
}

export function loadRollbackCapsule(
  paths: ServicePaths,
  deploymentId: string,
  expectedManifestSha256?: string,
): LoadedRollbackCapsule {
  const dir = rollbackCapsuleDir(paths, deploymentId);
  const manifestPath = rollbackCapsuleManifestPath(paths, deploymentId);
  if (!existsSync(manifestPath)) {
    throw new Error(`Rollback capsule manifest is missing at ${manifestPath}`);
  }
  const manifestText = readFileSync(manifestPath, "utf8");
  const actualManifestSha = sha256Text(manifestText);
  if (expectedManifestSha256 && actualManifestSha !== expectedManifestSha256) {
    throw new Error(
      `Rollback capsule integrity check failed for ${deploymentId}: manifest SHA-256 mismatch (expected ${expectedManifestSha256}, actual ${actualManifestSha})`,
    );
  }
  let manifest: RollbackCapsuleManifest;
  try {
    manifest = JSON.parse(manifestText) as RollbackCapsuleManifest;
  } catch (error) {
    throw new Error(`Rollback capsule manifest is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (manifest.version !== 1 || manifest.deploymentId !== deploymentId || !manifest.previous?.buildId || !Array.isArray(manifest.files)) {
    throw new Error(`Rollback capsule manifest has invalid structure for ${deploymentId}`);
  }

  const unitSnapshot = new Map<string, string | null>();
  for (const entry of manifest.files) {
    if (!entry.present) {
      unitSnapshot.set(entry.targetPath, null);
      continue;
    }
    if (!entry.backupRelPath || !entry.sha256) {
      throw new Error(`Rollback capsule file entry for ${entry.targetPath} is incomplete`);
    }
    const backupFullPath = resolve(dir, entry.backupRelPath);
    if (!backupFullPath.startsWith(`${resolve(dir)}${sep}`)) {
      throw new Error(`Rollback capsule file path escaped capsule directory: ${entry.backupRelPath}`);
    }
    if (!existsSync(backupFullPath)) {
      throw new Error(`Rollback capsule backup file is missing: ${backupFullPath}`);
    }
    const content = readFileSync(backupFullPath, "utf8");
    const actualSha = sha256Text(content);
    if (actualSha !== entry.sha256) {
      throw new Error(`Rollback capsule checksum mismatch for ${entry.targetPath}`);
    }
    unitSnapshot.set(entry.targetPath, content);
  }

  let environmentSnapshot: string | null = null;
  if (manifest.environment?.present) {
    if (!manifest.environment.backupRelPath || !manifest.environment.sha256) {
      throw new Error("Rollback capsule environment entry is incomplete");
    }
    const envBackupPath = resolve(dir, manifest.environment.backupRelPath);
    if (!envBackupPath.startsWith(`${resolve(dir)}${sep}`)) {
      throw new Error(`Rollback capsule environment path escaped capsule directory: ${manifest.environment.backupRelPath}`);
    }
    if (!existsSync(envBackupPath)) {
      throw new Error(`Rollback capsule environment backup is missing: ${envBackupPath}`);
    }
    const envMode = statSync(envBackupPath).mode & 0o777;
    if (process.platform !== "win32" && (envMode & 0o077) !== 0) {
      throw new Error(`Rollback capsule environment backup has unsafe permissions 0${envMode.toString(8)} (expected 0600)`);
    }
    const content = readFileSync(envBackupPath, "utf8");
    const actualSha = sha256Text(content);
    if (actualSha !== manifest.environment.sha256) {
      throw new Error("Rollback capsule checksum mismatch for environment backup");
    }
    environmentSnapshot = content;
  }

  const previousEnablement = new Map<string, boolean | null>();
  for (const unit of manifest.previousMembers) {
    const val = manifest.previousEnablement?.[unit];
    previousEnablement.set(unit, typeof val === "boolean" ? val : null);
  }

  return {
    manifest,
    unitSnapshot,
    environmentSnapshot,
    previousMembers: [...manifest.previousMembers],
    previousEnablement,
    previous: manifest.previous,
    preMutationLiveSchema: manifest.preMutationLiveSchema,
  };
}
