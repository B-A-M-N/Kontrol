// Authoritative active-generation resolver shared by bin/kontrol.mjs,
// scripts/start.mjs, and start-all.sh.
//
// Authority selection mirrors src/deployment-reconciliation.ts
// (inspectUnifiedDeploymentReconciliation):
//   1. Live server.identity.json + committed service.json (systemd track).
//   2. Committed service.json (systemd track, even when server is stopped).
//   3. Tmux generation.json ONLY when it belongs to the applicable deployment
//      track (never allowed to override a live or committed systemd deployment
//      from a different artifact root).
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function readBuildMeta(directory) {
  return readJsonFile(join(directory, "build-meta.json"));
}

export function validateArtifactDirectory(directory) {
  if (!directory || typeof directory !== "string") {
    return "artifact path is empty";
  }
  if (!existsSync(join(directory, "cli.js"))) {
    return `artifact at ${directory} has no cli.js`;
  }
  const meta = readBuildMeta(directory);
  if (!meta) return `artifact at ${directory} has no build-meta.json`;
  return undefined;
}

export function processStartToken(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closingParen = stat.lastIndexOf(")");
    if (closingParen >= 0) {
      const fields = stat.slice(closingParen + 2).trim().split(/\s+/);
      const startTime = fields[19];
      if (startTime) return `proc:${startTime}`;
    }
  } catch {
    // Non-Linux or inaccessible /proc falls back to started: timestamp check.
  }
  return undefined;
}

export function isRuntimeIdentityLive(identity) {
  if (!identity || typeof identity.pid !== "number" || !Number.isInteger(identity.pid) || identity.pid <= 0) {
    return false;
  }
  try {
    process.kill(identity.pid, 0);
  } catch {
    return false;
  }
  if (typeof identity.processStartTime !== "string" || identity.processStartTime.startsWith("started:")) {
    return true;
  }
  const liveToken = processStartToken(identity.pid);
  return liveToken !== undefined && liveToken === identity.processStartTime;
}

export function defaultProductionStateDir(env = process.env) {
  const dataHome = env.XDG_DATA_HOME && env.XDG_DATA_HOME.trim().length > 0
    ? resolve(env.XDG_DATA_HOME.trim())
    : join(env.HOME && env.HOME.trim().length > 0 ? env.HOME.trim() : homedir(), ".local", "share");
  return resolve(join(dataHome, "kontrol"));
}

/**
 * Return true only when `generationArtifactPath` lives under the same artifact
 * root directory as `referenceArtifactPath` (matching the track-isolation rule
 * in inspectUnifiedDeploymentReconciliation).
 */
export function isSameArtifactTrack(referenceArtifactPath, generationArtifactPath) {
  if (!referenceArtifactPath || !generationArtifactPath) return false;
  const refRoot = dirname(resolve(referenceArtifactPath));
  const genPath = resolve(generationArtifactPath);
  return genPath === refRoot || genPath.startsWith(`${refRoot}/`);
}

function normalizeArtifact(candidatePath, expectedBuildId) {
  if (typeof candidatePath !== "string" || candidatePath.trim().length === 0) return undefined;
  const resolvedPath = resolve(candidatePath.trim());
  if (!existsSync(resolvedPath)) return undefined;
  let canonical;
  try {
    canonical = realpathSync(resolvedPath);
  } catch {
    return undefined;
  }
  if (validateArtifactDirectory(canonical)) return undefined;
  const meta = readBuildMeta(canonical);
  if (expectedBuildId && meta?.buildId && meta.buildId !== expectedBuildId) {
    return undefined;
  }
  return {
    artifactPath: canonical,
    buildId: meta?.buildId ?? expectedBuildId,
    meta,
  };
}

/**
 * Resolve the authoritative deployed generation from a Kontrol state directory.
 *
 * Precedence:
 *   1. Live server.identity.json + committed service.json agreement
 *   2. Live server.identity.json (when no conflicting committed service.json)
 *   3. Committed service.json (systemd deployment authority)
 *   4. Active tmux generation.json ONLY when no committed systemd manifest
 *      exists and no live runtime from another track owns the state dir.
 */
export function resolveActiveGeneration(options = {}) {
  const env = options.env ?? process.env;
  const isLive = options.isProcessLive ?? isRuntimeIdentityLive;
  const stateDir = options.stateDir
    ? resolve(options.stateDir)
    : (env.KONTROL_STATE_DIR && env.KONTROL_STATE_DIR.trim().length > 0
      ? resolve(env.KONTROL_STATE_DIR.trim())
      : defaultProductionStateDir(env));

  if (!existsSync(stateDir)) return undefined;

  const serviceManifest = readJsonFile(join(stateDir, "service.json"));
  const runtimeIdentity = readJsonFile(join(stateDir, "server.identity.json"));
  const generationRecord = readJsonFile(join(stateDir, "generation.json"));

  const liveIdentity = runtimeIdentity && isLive(runtimeIdentity) ? runtimeIdentity : undefined;
  const liveArtifact = liveIdentity
    ? normalizeArtifact(liveIdentity.artifactPath, liveIdentity.buildId)
    : undefined;
  const serviceArtifact = serviceManifest
    ? normalizeArtifact(serviceManifest.artifactPath, serviceManifest.buildId)
    : undefined;

  if (liveArtifact && serviceArtifact) {
    const matchesCommitted = liveArtifact.artifactPath === serviceArtifact.artifactPath
      && (!serviceArtifact.buildId || !liveArtifact.buildId || liveArtifact.buildId === serviceArtifact.buildId);
    return {
      artifactPath: matchesCommitted ? serviceArtifact.artifactPath : liveArtifact.artifactPath,
      buildId: matchesCommitted ? serviceArtifact.buildId : liveArtifact.buildId,
      source: matchesCommitted ? "live_systemd" : "live_runtime",
      stateDir,
      livePid: liveIdentity.pid,
      ...(generationRecord?.artifactPath && !isSameArtifactTrack(liveArtifact.artifactPath, generationRecord.artifactPath)
        ? { ignoredGenerationTrack: generationRecord.artifactPath }
        : {}),
    };
  }

  if (liveArtifact) {
    return {
      artifactPath: liveArtifact.artifactPath,
      buildId: liveArtifact.buildId,
      source: "live_runtime",
      stateDir,
      livePid: liveIdentity.pid,
      ...(generationRecord?.artifactPath && !isSameArtifactTrack(liveArtifact.artifactPath, generationRecord.artifactPath)
        ? { ignoredGenerationTrack: generationRecord.artifactPath }
        : {}),
    };
  }

  if (serviceArtifact) {
    return {
      artifactPath: serviceArtifact.artifactPath,
      buildId: serviceArtifact.buildId,
      source: "committed_service",
      stateDir,
      ...(generationRecord?.artifactPath && !isSameArtifactTrack(serviceArtifact.artifactPath, generationRecord.artifactPath)
        ? { ignoredGenerationTrack: generationRecord.artifactPath }
        : {}),
    };
  }

  // Tmux generation.json is considered only when no systemd service.json or
  // live runtime from another track is authoritative.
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

export function isSourceCheckout(packageRoot) {
  return existsSync(join(packageRoot, ".git")) && existsSync(join(packageRoot, "src", "cli.ts"));
}

/**
 * Resolve which `<artifactPath>/cli.js` the `kontrol` bin launcher should
 * execute.
 *
 * Two explicit modes:
 *   - Installed npm package (!sourceCheckout): always run this package's own
 *     `dist/cli.js`.
 *   - Source checkout / npm-link (sourceCheckout): resolve the authoritative
 *     deployed generation first (service.json + live server.identity.json,
 *     with tmux generation.json only when applicable), falling back to
 *     `.kontrol-build-result.json`, symlinked `dist/`, or checkout `dist/`.
 */
export function resolveCliArtifact(options = {}) {
  const env = options.env ?? process.env;
  const packageRoot = resolve(options.packageRoot);
  const sourceCheckout = options.sourceCheckout ?? isSourceCheckout(packageRoot);

  const explicit = options.explicitArtifactPath ?? env.KONTROL_CLI_ARTIFACT_PATH;
  if (explicit && explicit.trim().length > 0) {
    const artifactPath = resolve(packageRoot, explicit.trim());
    const problem = validateArtifactDirectory(artifactPath);
    if (problem) {
      return { refusal: true, reason: `KONTROL_CLI_ARTIFACT_PATH: ${problem}` };
    }
    const canonical = realpathSync(artifactPath);
    return {
      artifactPath: canonical,
      buildId: readBuildMeta(canonical)?.buildId,
      mode: "override",
      source: "env_override",
    };
  }

  // Mode 1: Normal installed npm package — always run its own packaged dist/.
  if (!sourceCheckout) {
    const packagedDist = join(packageRoot, "dist");
    if (!existsSync(join(packagedDist, "cli.js"))) {
      return { refusal: true, reason: `installed package at ${packageRoot} is missing dist/cli.js` };
    }
    const canonical = realpathSync(packagedDist);
    return {
      artifactPath: canonical,
      buildId: readBuildMeta(canonical)?.buildId,
      mode: "installed_package",
      source: "packaged_dist",
    };
  }

  // Mode 2: Source checkout / npm-link — consult the active deployment authority.
  const active = resolveActiveGeneration({
    stateDir: options.stateDir,
    env,
    isProcessLive: options.isProcessLive,
  });
  if (active) {
    return {
      artifactPath: active.artifactPath,
      buildId: active.buildId,
      mode: "source_checkout",
      source: active.source,
      stateDir: active.stateDir,
      ...(active.ignoredGenerationTrack ? { ignoredGenerationTrack: active.ignoredGenerationTrack } : {}),
    };
  }

  // Fallback for an undeployed source checkout: atomic build result -> symlinked dist -> regular dist.
  const resultPath = env.KONTROL_BUILD_RESULT_PATH
    ? resolve(packageRoot, env.KONTROL_BUILD_RESULT_PATH)
    : join(packageRoot, ".kontrol-build-result.json");
  if (existsSync(resultPath)) {
    const result = readJsonFile(resultPath);
    const built = normalizeArtifact(result?.artifactPath ? resolve(packageRoot, result.artifactPath) : undefined, result?.buildId);
    if (built) {
      return {
        artifactPath: built.artifactPath,
        buildId: built.buildId,
        mode: "source_checkout",
        source: "build_result",
      };
    }
  }

  const distPath = join(packageRoot, "dist");
  const distIsSymlink = (() => {
    try { return lstatSync(distPath).isSymbolicLink(); } catch { return false; }
  })();
  if (distIsSymlink) {
    try {
      const target = realpathSync(distPath);
      if (!validateArtifactDirectory(target)) {
        return {
          artifactPath: target,
          buildId: readBuildMeta(target)?.buildId,
          mode: "source_checkout",
          source: "dist_symlink",
        };
      }
    } catch {
      const raw = readlinkSync(distPath);
      return { refusal: true, reason: `dist/ is a broken symlink (${raw}). Run \`npm run build\`.` };
    }
  }

  if (existsSync(join(distPath, "cli.js"))) {
    const canonical = realpathSync(distPath);
    return {
      artifactPath: canonical,
      buildId: readBuildMeta(canonical)?.buildId,
      mode: "source_checkout",
      source: "checkout_dist",
    };
  }

  return {
    refusal: true,
    reason: "No deployed Kontrol generation or built CLI artifact found. Run `npm run build` or deploy a release.",
  };
}
