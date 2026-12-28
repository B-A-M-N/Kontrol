import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { isRuntimeIdentityLive, readBuildIdentity, readRuntimeIdentity, type BuildIdentity } from "../runtime-identity.js";
import { canonicalProductionDirectory } from "../state-directory.js";

export type ActiveGenerationSource =
  | "live_systemd"
  | "live_runtime"
  | "committed_service"
  | "tmux_generation";

export interface ActiveGenerationResolution {
  artifactPath: string;
  buildId?: string;
  source: ActiveGenerationSource;
  stateDir: string;
  livePid?: number;
  ignoredGenerationTrack?: string;
}

interface ServiceManifestLike {
  buildId?: unknown;
  artifactPath?: unknown;
}

interface GenerationRecordLike {
  status?: unknown;
  activeBuildId?: unknown;
  artifactPath?: unknown;
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function normalizeArtifact(candidatePath: unknown, expectedBuildId?: unknown): { artifactPath: string; buildId?: string; meta: BuildIdentity } | undefined {
  if (typeof candidatePath !== "string" || candidatePath.trim().length === 0) return undefined;
  const resolved = resolve(candidatePath.trim());
  if (!existsSync(join(resolved, "cli.js")) || !existsSync(join(resolved, "build-meta.json"))) return undefined;
  let canonical: string;
  try {
    canonical = realpathSync(resolved);
  } catch {
    return undefined;
  }
  const meta = readBuildIdentity(join(canonical, "build-meta.json"));
  const expected = typeof expectedBuildId === "string" && expectedBuildId.length > 0 ? expectedBuildId : undefined;
  if (expected && meta.buildId && meta.buildId !== expected) return undefined;
  return {
    artifactPath: canonical,
    buildId: meta.buildId ?? expected,
    meta,
  };
}

/**
 * Shared deployment-track comparison used by both deployment reconciliation
 * and active-generation selection: a tmux generation.json record only applies
 * when its artifact lives under the same artifact root as the live/committed
 * runtime.
 */
export function isSameArtifactTrack(referenceArtifactPath?: string, generationArtifactPath?: string): boolean {
  if (!referenceArtifactPath || !generationArtifactPath) return false;
  const refRoot = dirname(resolve(referenceArtifactPath));
  const genPath = resolve(generationArtifactPath);
  return genPath === refRoot || genPath.startsWith(`${refRoot}${sep}`);
}

/**
 * Resolve the authoritative deployed Kontrol generation for `stateDir`.
 *
 * Precedence matches `inspectUnifiedDeploymentReconciliation`:
 *   1. Live `server.identity.json` + committed `service.json`
 *   2. Live `server.identity.json`
 *   3. Committed `service.json`
 *   4. Active tmux `generation.json` only when no systemd deployment exists
 */
export function resolveActiveGeneration(options: {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  isProcessLive?: (identity: NonNullable<ReturnType<typeof readRuntimeIdentity>>) => boolean;
} = {}): ActiveGenerationResolution | undefined {
  const env = options.env ?? process.env;
  const isLive = options.isProcessLive ?? isRuntimeIdentityLive;
  const stateDir = options.stateDir
    ? resolve(options.stateDir)
    : (env.KONTROL_STATE_DIR?.trim()
      ? resolve(env.KONTROL_STATE_DIR.trim())
      : canonicalProductionDirectory(env));

  if (!existsSync(stateDir)) return undefined;

  const serviceManifest = readJson<ServiceManifestLike>(join(stateDir, "service.json"));
  const runtimeIdentity = readRuntimeIdentity(stateDir);
  const generationRecord = readJson<GenerationRecordLike>(join(stateDir, "generation.json"));

  const liveIdentity = runtimeIdentity && isLive(runtimeIdentity) ? runtimeIdentity : undefined;
  const liveArtifact = liveIdentity
    ? normalizeArtifact(liveIdentity.artifactPath, liveIdentity.buildId)
    : undefined;
  const serviceArtifact = serviceManifest
    ? normalizeArtifact(serviceManifest.artifactPath, serviceManifest.buildId)
    : undefined;

  const genPath = generationRecord?.status === "active" && typeof generationRecord?.artifactPath === "string"
    ? generationRecord.artifactPath
    : undefined;

  if (liveArtifact && serviceArtifact) {
    const matchesCommitted = liveArtifact.artifactPath === serviceArtifact.artifactPath
      && (!serviceArtifact.buildId || !liveArtifact.buildId || liveArtifact.buildId === serviceArtifact.buildId);
    return {
      artifactPath: matchesCommitted ? serviceArtifact.artifactPath : liveArtifact.artifactPath,
      buildId: matchesCommitted ? serviceArtifact.buildId : liveArtifact.buildId,
      source: matchesCommitted ? "live_systemd" : "live_runtime",
      stateDir,
      livePid: liveIdentity?.pid,
      ...(genPath && !isSameArtifactTrack(liveArtifact.artifactPath, genPath)
        ? { ignoredGenerationTrack: genPath }
        : {}),
    };
  }

  if (liveArtifact) {
    return {
      artifactPath: liveArtifact.artifactPath,
      buildId: liveArtifact.buildId,
      source: "live_runtime",
      stateDir,
      livePid: liveIdentity?.pid,
      ...(genPath && !isSameArtifactTrack(liveArtifact.artifactPath, genPath)
        ? { ignoredGenerationTrack: genPath }
        : {}),
    };
  }

  if (serviceArtifact) {
    return {
      artifactPath: serviceArtifact.artifactPath,
      buildId: serviceArtifact.buildId,
      source: "committed_service",
      stateDir,
      ...(genPath && !isSameArtifactTrack(serviceArtifact.artifactPath, genPath)
        ? { ignoredGenerationTrack: genPath }
        : {}),
    };
  }

  if (generationRecord && generationRecord.status === "active") {
    const genArtifact = normalizeArtifact(generationRecord.artifactPath, generationRecord.activeBuildId);
    if (genArtifact) {
      return {
        artifactPath: genArtifact.artifactPath,
        buildId: genArtifact.buildId,
        source: "tmux_generation",
        stateDir,
      };
    }
  }

  return undefined;
}
