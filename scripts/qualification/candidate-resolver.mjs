/**
 * Authoritative compiled-candidate resolver & provenance verifier (K166-35, NC-69, NC-70).
 *
 * Guarantees that candidate qualification suites:
 *  1. Require an explicit candidate release directory.
 *  2. Load `build-meta.json` and independently recompute `contentSha256` (v5).
 *  3. Verify `buildId` against an optional expected build ID (refusing mismatches: NC-69).
 *  4. Resolve executable modules strictly inside the candidate's realpath tree,
 *     refusing any path escaping into repository `src/` or `.ts` source files (NC-70).
 *  5. Record every loaded module's resolved absolute path for provenance reporting.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { releaseContentHashV5 } from "../lib/release-hash-v5.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..");
const REPO_SRC_REALPATH = realpathSync(join(REPO_ROOT, "src"));

export class CandidateProvenanceError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = "CandidateProvenanceError";
    this.code = code;
  }
}

export function resolveCandidateDirectory(explicitDir) {
  const raw = explicitDir
    || process.env.KONTROL_CANDIDATE_DIR
    || process.env.KONTROL_ARTIFACT_PATH
    || "";
  if (!raw || typeof raw !== "string" || raw.trim().length === 0) {
    throw new CandidateProvenanceError(
      "candidate_dir_required",
      "A compiled candidate release directory is required (pass --candidate <dir> or set KONTROL_CANDIDATE_DIR).",
    );
  }
  const abs = resolve(raw.trim());
  if (!existsSync(abs)) {
    throw new CandidateProvenanceError(
      "candidate_dir_missing",
      `Candidate directory does not exist: ${abs}`,
    );
  }
  return realpathSync(abs);
}

/**
 * Verify candidate metadata, recompute v5 content hash, verify optional
 * expectedBuildId / expectedContentSha256, and return a provenance-tracked loader.
 */
export function loadVerifiedCandidate(options = {}) {
  const candidateDir = resolveCandidateDirectory(options.candidateDir);
  const metaPath = join(candidateDir, "build-meta.json");
  if (!existsSync(metaPath)) {
    throw new CandidateProvenanceError(
      "candidate_meta_missing",
      `Candidate build-meta.json missing at ${metaPath}`,
    );
  }
  const realMetaPath = realpathSync(metaPath);
  if (realMetaPath !== join(candidateDir, "build-meta.json")) {
    throw new CandidateProvenanceError(
      "candidate_meta_escape",
      `Candidate build-meta.json symlink escapes candidate directory: ${realMetaPath}`,
    );
  }

  let metadata;
  try {
    metadata = JSON.parse(readFileSync(metaPath, "utf8"));
  } catch (err) {
    throw new CandidateProvenanceError(
      "candidate_meta_unreadable",
      `Candidate build-meta.json is unreadable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!metadata?.buildId || typeof metadata.buildId !== "string") {
    throw new CandidateProvenanceError("candidate_meta_invalid", "build-meta.json missing valid buildId.");
  }
  if (!metadata?.contentSha256 || typeof metadata.contentSha256 !== "string") {
    throw new CandidateProvenanceError("candidate_meta_invalid", "build-meta.json missing valid contentSha256.");
  }

  const expectedBuildId = options.expectedBuildId || process.env.KONTROL_EXPECTED_BUILD_ID || undefined;
  if (expectedBuildId && metadata.buildId !== expectedBuildId) {
    throw new CandidateProvenanceError(
      "candidate_build_id_mismatch",
      `Candidate buildId "${metadata.buildId}" does not match expected buildId "${expectedBuildId}".`,
    );
  }

  const recomputedContentSha256 = releaseContentHashV5(candidateDir);
  if (recomputedContentSha256 !== metadata.contentSha256) {
    throw new CandidateProvenanceError(
      "candidate_hash_mismatch",
      `Recomputed contentSha256 (${recomputedContentSha256}) does not match build-meta.json (${metadata.contentSha256}).`,
    );
  }
  if (options.expectedContentSha256 && recomputedContentSha256 !== options.expectedContentSha256) {
    throw new CandidateProvenanceError(
      "candidate_expected_hash_mismatch",
      `Candidate contentSha256 (${recomputedContentSha256}) does not match expected (${options.expectedContentSha256}).`,
    );
  }

  const loadedModules = [];

  function resolveArtifactPath(relPath) {
    if (typeof relPath !== "string" || relPath.trim().length === 0) {
      throw new CandidateProvenanceError("candidate_module_invalid", "Module path must be a non-empty relative path.");
    }
    if (isAbsolute(relPath)) {
      throw new CandidateProvenanceError(
        "candidate_source_escape",
        `Absolute module path "${relPath}" is forbidden during candidate qualification.`,
      );
    }
    if (/\.(ts|tsx)$/i.test(relPath)) {
      throw new CandidateProvenanceError(
        "candidate_source_escape",
        `TypeScript source path "${relPath}" is forbidden during compiled-candidate qualification.`,
      );
    }
    const target = resolve(candidateDir, relPath);
    const relToCandidate = relative(candidateDir, target);
    if (relToCandidate.startsWith("..") || isAbsolute(relToCandidate)) {
      throw new CandidateProvenanceError(
        "candidate_source_escape",
        `Module path "${relPath}" escapes candidate directory "${candidateDir}".`,
      );
    }
    if (!existsSync(target)) {
      throw new CandidateProvenanceError(
        "candidate_module_missing",
        `Candidate artifact file does not exist: ${target}`,
      );
    }
    const realTarget = realpathSync(target);
    const relReal = relative(candidateDir, realTarget);
    if (relReal.startsWith("..") || isAbsolute(relReal)) {
      throw new CandidateProvenanceError(
        "candidate_source_escape",
        `Resolved path "${realTarget}" escapes candidate directory "${candidateDir}".`,
      );
    }
    const relToSrc = relative(REPO_SRC_REALPATH, realTarget);
    if (!relToSrc.startsWith("..") && !isAbsolute(relToSrc)) {
      throw new CandidateProvenanceError(
        "candidate_source_escape",
        `Resolved module "${realTarget}" points inside repository src/ tree.`,
      );
    }
    return { relPath, resolvedPath: realTarget };
  }

  async function importModule(relJsPath) {
    const { relPath, resolvedPath } = resolveArtifactPath(relJsPath);
    const fileUrl = pathToFileURL(resolvedPath).href;
    const mod = await import(fileUrl);
    loadedModules.push({ relPath, resolvedPath });
    return mod;
  }

  function resolveFile(relPath) {
    const { relPath: p, resolvedPath } = resolveArtifactPath(relPath);
    loadedModules.push({ relPath: p, resolvedPath });
    return resolvedPath;
  }

  return {
    candidateDir,
    metadata,
    recomputedContentSha256,
    importModule,
    resolveFile,
    getLoadedModules: () => [...loadedModules],
    provenanceSummary: () => ({
      candidateDir,
      buildId: metadata.buildId,
      gitSha: metadata.gitSha,
      gitDirty: metadata.gitDirty,
      schemaVersion: metadata.schemaVersion,
      schemaHash: metadata.schemaHash,
      contentSha256: recomputedContentSha256,
      loadedModuleCount: loadedModules.length,
      loadedModules: loadedModules.map((m) => ({
        relPath: m.relPath,
        resolvedPath: m.resolvedPath,
      })),
    }),
  };
}

export function parseCandidateCliArgs(argv = process.argv.slice(2)) {
  let candidateDir;
  let expectedBuildId;
  let jsonOut;
  let benchmark = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--candidate" && argv[i + 1]) {
      candidateDir = argv[++i];
    } else if (arg === "--expected-build-id" && argv[i + 1]) {
      expectedBuildId = argv[++i];
    } else if (arg === "--json-out" && argv[i + 1]) {
      jsonOut = argv[++i];
    } else if (arg === "--benchmark") {
      benchmark = true;
    } else if (!arg.startsWith("-") && !candidateDir) {
      candidateDir = arg;
    }
  }
  return { candidateDir, expectedBuildId, jsonOut, benchmark };
}
