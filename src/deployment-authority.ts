/**
 * Authoritative active-generation resolution.
 *
 * `generation.json` is written by the tmux-track launcher only. A systemd
 * deployment never updates it, so a checkout's stale tmux record can name a
 * build the running service does not serve. Comparing that record as live
 * authority produces false drift (and false "resolved" build identity).
 *
 * The active generation is therefore derived from the live runtime first:
 *   1. runtime.lock   — the launcher that owns the running process
 *   2. server.identity.json — the live server process identity
 *   3. service.json   — the committed service manifest
 *   4. generation.json — only when nothing better exists (tmux track)
 *
 * A persisted generation record is compared with the live authority only when
 * it belongs to the SAME deployment track (its artifact lives under the
 * authority's artifact root). A record from another track is historical: it is
 * reported, never treated as ownership evidence.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { isRuntimeIdentityLive, readRuntimeIdentity } from "./runtime-identity.js";
import { isRuntimeLockLive, readRuntimeLock } from "./runtime-lock.js";

export interface GenerationRecord {
  status?: string;
  generationId?: string;
  requestedBuildId?: string;
  activeBuildId?: string;
  artifactPath?: string;
}

export interface ServiceManifestIdentity {
  buildId?: string;
  artifactPath?: string;
}

export type GenerationAuthoritySource =
  | "runtime-lock"
  | "server-identity"
  | "service-manifest"
  | "generation-record"
  | "unavailable";

export type GenerationRecordTrackStatus = "live" | "historical" | "unavailable";

export interface GenerationAuthority {
  /** Authoritative active build id, when one can be established. */
  activeBuildId?: string;
  generationId?: string;
  artifactPath?: string;
  source: GenerationAuthoritySource;
  /** K-REV-030: deployment instance identity from server.identity.json. */
  instanceId?: string;
  /** True when the persisted generation record belongs to the live track. */
  generationRecordSameTrack: boolean;
  generationRecordActiveBuildId?: string;
  generationRecordStatus: GenerationRecordTrackStatus;
  detail: string;
}

function readJsonObject(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function readGenerationRecord(stateDir: string): GenerationRecord | undefined {
  const record = readJsonObject(join(stateDir, "generation.json"));
  if (!record) return undefined;
  return {
    status: stringField(record.status),
    generationId: stringField(record.generationId),
    requestedBuildId: stringField(record.requestedBuildId),
    activeBuildId: stringField(record.activeBuildId),
    artifactPath: stringField(record.artifactPath),
  };
}

export function readServiceManifestIdentity(stateDir: string): ServiceManifestIdentity | undefined {
  const manifest = readJsonObject(join(stateDir, "service.json"));
  if (!manifest) return undefined;
  return {
    buildId: stringField(manifest.buildId),
    artifactPath: stringField(manifest.artifactPath),
  };
}

function readRuntimeLockSafely(stateDir: string) {
  try {
    return readRuntimeLock(stateDir);
  } catch {
    return undefined;
  }
}

/**
 * Same-track rule shared with deployment reconciliation: the record's artifact
 * must live under the authority's artifact root.
 */
export function generationRecordIsSameTrack(authorityArtifactPath: string | undefined, recordArtifactPath: string | undefined): boolean {
  if (!authorityArtifactPath || !recordArtifactPath) return false;
  const root = dirname(resolve(authorityArtifactPath));
  const recordArtifact = resolve(recordArtifactPath);
  return recordArtifact === root || recordArtifact.startsWith(`${root}${sep}`);
}

export function resolveGenerationAuthority(stateDir: string): GenerationAuthority {
  const generation = readGenerationRecord(stateDir);
  const recordActiveBuildId = generation?.activeBuildId;
  const recordArtifactPath = generation?.artifactPath;

  let activeBuildId: string | undefined;
  let generationId: string | undefined;
  let artifactPath: string | undefined;
  let source: GenerationAuthoritySource = "unavailable";

  const lock = readRuntimeLockSafely(stateDir);
  if (lock && isRuntimeLockLive(lock) && lock.buildId) {
    activeBuildId = lock.buildId;
    generationId = lock.generationId;
    artifactPath = lock.artifactPath;
    source = "runtime-lock";
  } else {
    const identity = readRuntimeIdentity(stateDir);
    if (identity && isRuntimeIdentityLive(identity) && identity.buildId) {
      activeBuildId = identity.buildId;
      generationId = identity.generationId;
      artifactPath = identity.artifactPath;
      source = "server-identity";
    } else {
      const manifest = readServiceManifestIdentity(stateDir);
      if (manifest?.buildId) {
        activeBuildId = manifest.buildId;
        artifactPath = manifest.artifactPath;
        source = "service-manifest";
      } else if (recordActiveBuildId) {
        activeBuildId = recordActiveBuildId;
        generationId = generation?.generationId;
        artifactPath = recordArtifactPath;
        source = "generation-record";
      }
    }
  }

  const sameTrack = generationRecordIsSameTrack(artifactPath, recordArtifactPath);
  const recordStatus: GenerationRecordTrackStatus = !generation
    ? "unavailable"
    : sameTrack ? "live" : "historical";

  const detail = source === "unavailable"
    ? "no live runtime lock, server identity, service manifest, or generation record"
    : `active=${activeBuildId ?? "unknown"} source=${source} generation=${generationId ?? "unknown"} artifact=${artifactPath ?? "unknown"}`
      + (generation
        ? `; generation record active=${recordActiveBuildId ?? "unknown"} track=${recordStatus}`
        : "; no generation record");

  // K-REV-030: the deployment instance identity (server.identity.json) lets
  // evidence consumers require that the SAME instance endured the soak and
  // the uptime window — two deployments of one build cannot pool evidence.
  const authorityIdentity = readRuntimeIdentity(stateDir);

  return {
    activeBuildId,
    generationId,
    artifactPath,
    source,
    instanceId: authorityIdentity?.instanceId,
    generationRecordSameTrack: sameTrack,
    generationRecordActiveBuildId: recordActiveBuildId,
    generationRecordStatus: recordStatus,
    detail,
  };
}
