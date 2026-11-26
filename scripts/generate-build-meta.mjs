// P1 #51: Generate immutable build metadata at build time.
// This is run as part of the build pipeline so the running artifact
// can report its true identity (not the current working tree state).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = process.env.KONTROL_BUILD_OUTPUT_DIR
  ? resolve(root, process.env.KONTROL_BUILD_OUTPUT_DIR)
  : join(root, "dist");

function getGitSha() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", cwd: root, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return process.env.GIT_SHA || "unknown";
  }
}

function getGitDirty() {
  try {
    const status = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8", cwd: root, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return status ? status.split("\n").length : 0;
  } catch {
    return Number(process.env.GIT_DIRTY) || 0;
  }
}

function getPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    return pkg.version ?? "0.0.0";
  } catch {
    return process.env.PACKAGE_VERSION || "0.0.0";
  }
}

function getSchemaHash() {
  try {
    const migrationsDir = join(root, "src/db/migrations");
    const hash = createHash("sha256");
    if (existsSync(migrationsDir)) {
      for (const f of readdirSync(migrationsDir).sort()) {
        const content = readFileSync(join(migrationsDir, f), "utf8");
        hash.update(f).update(content);
      }
    } else {
      const migrationFile = join(root, "src/db/migrations.ts");
      if (existsSync(migrationFile)) hash.update("migrations.ts").update(readFileSync(migrationFile, "utf8"));
    }
    return hash.digest("hex").slice(0, 12);
  } catch {
    return process.env.SCHEMA_HASH || "unknown";
  }
}

function getSchemaVersion() {
  try {
    const migrationFile = join(root, "src/db/migrations.ts");
    const source = readFileSync(migrationFile, "utf8");
    const versions = [...source.matchAll(/\{\s*version:\s*(\d+)\s*,/g)]
      .map((match) => Number(match[1]))
      .filter((version) => Number.isInteger(version));
    return versions.length > 0 ? Math.max(...versions) : 0;
  } catch {
    return Number(process.env.SCHEMA_VERSION) || 0;
  }
}

/**
 * Reuse the same authority the runtime uses: derive the MCP surface identity
 * from the immutable artifact version + content digest. A static source
 * declaration is not an identity for a built executable.
 */
async function getToolSurfaceVersion(packageVersion, contentSha256) {
  const runtimeAuthority = await import(pathToFileURL(join(distDir, "mcp/tool-logging.js")).href);
  if (typeof runtimeAuthority.mcpServerVersionFromBuildMeta !== "function") {
    throw new Error("Built runtime does not export mcpServerVersionFromBuildMeta; refusing to invent a tool-surface version.");
  }
  const derived = runtimeAuthority.mcpServerVersionFromBuildMeta({
    version: packageVersion,
    contentSha256,
  });
  if (!derived) {
    throw new Error("Unable to derive tool-surface version from build metadata.");
  }
  return derived;
}

const schemaVersion = getSchemaVersion();
const packageVersion = getPackageVersion();
const contentSha256 = process.env.KONTROL_CONTENT_SHA256;
const toolSurfaceVersion = contentSha256
  ? await getToolSurfaceVersion(packageVersion, contentSha256)
  : packageVersion;
const releaseFormatVersion = Number(process.env.KONTROL_RELEASE_FORMAT_VERSION || 1);
const workspaceAppPath = join(distDir, "ui", "workspace-app.html");
if (!existsSync(workspaceAppPath)) {
  throw new Error(`Cannot generate release metadata without ${workspaceAppPath}`);
}
const workspaceAppBuildId = createHash("sha256")
  .update(readFileSync(workspaceAppPath))
  .digest("hex")
  .slice(0, 12);
let workspaceAppHistory = [];
try {
  workspaceAppHistory = JSON.parse(process.env.KONTROL_WORKSPACE_APP_HISTORY ?? "[]");
} catch {
  throw new Error("KONTROL_WORKSPACE_APP_HISTORY must be a JSON array");
}
if (!Array.isArray(workspaceAppHistory) || workspaceAppHistory.length > 64) {
  throw new Error("KONTROL_WORKSPACE_APP_HISTORY must contain at most 64 release entries");
}
for (const entry of workspaceAppHistory) {
  if (typeof entry?.releaseBuildId !== "string"
    || !/^[A-Za-z0-9._-]{1,128}$/.test(entry.releaseBuildId)
    || typeof entry?.workspaceAppBuildId !== "string"
    || !/^[a-f0-9]{12}$/i.test(entry.workspaceAppBuildId)
    || typeof entry?.buildTimestamp !== "string"
    || !Number.isFinite(Date.parse(entry.buildTimestamp))) {
    throw new Error("KONTROL_WORKSPACE_APP_HISTORY contains an invalid release entry");
  }
}

// P0 (published dependency closure): record the EXACT resolved versions of the
// runtime dependencies this candidate was built and qualified against, from
// the lockfile of the build environment. The packaging stage pins the
// published package.json to these exact versions, so installing
// @b-a-m-n/kontrol@X later resolves the same dependency closure exercised by
// qualification — a caret range in the published manifest would qualify one
// closure and ship another.
function resolvedRuntimeDependencies() {
  let lock;
  try {
    lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  } catch {
    return undefined; // no lockfile (never true for a real build)
  }
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const declared = {
    ...(manifest.dependencies ?? {}),
    ...(manifest.optionalDependencies ?? {}),
  };
  const resolved = {};
  const missing = [];
  for (const name of Object.keys(declared).sort()) {
    const entry = lock.packages?.[`node_modules/${name}`];
    if (entry?.version) resolved[name] = entry.version;
    else missing.push(name);
  }
  if (missing.length > 0) {
    throw new Error(`package-lock.json is missing resolved versions for runtime dependencies: ${missing.join(", ")}. Run npm install.`);
  }
  return resolved;
}

const buildMeta = {
  version: packageVersion,
  gitSha: getGitSha(),
  gitDirty: getGitDirty(),
  buildTimestamp: process.env.KONTROL_BUILD_TIMESTAMP || new Date().toISOString(),
  // contentSha256 identifies the executable/UI tree independently of source
  // provenance. Atomic builds use a separate buildId for the exact immutable
  // release, so metadata from a different source snapshot can never be
  // silently reused for identical output bytes.
  contentSha256: contentSha256 || undefined,
  schemaHash: getSchemaHash(),
  // Older schemas are upgraded in place by the migration chain. Future
  // schemas are rejected fail-closed, so these bounds describe what this
  // artifact can actually open rather than promising downgrade support.
  schemaVersion,
  minReadableSchemaVersion: 0,
  maxReadableSchemaVersion: schemaVersion,
  schemaCompatibility: "upgrade-in-place; downgrade-via-versioned-backup",
  releaseFormatVersion,
  workspaceAppBuildId,
  workspaceAppHistory,
  toolSurfaceVersion,
  nodeVersion: process.version,
  // Exact runtime-dependency closure of the qualification environment (P0).
  dependencies: resolvedRuntimeDependencies(),
};
// build-atomic.mjs supplies the ID after the final candidate bytes are known.
// Keep the fallback for direct tooling/tests, but never emit a preliminary ID
// during an atomic build.
buildMeta.buildId = process.env.KONTROL_BUILD_ID || createHash("sha256")
  .update(JSON.stringify({
    version: buildMeta.version,
    gitSha: buildMeta.gitSha,
    gitDirty: buildMeta.gitDirty,
    schemaHash: buildMeta.schemaHash,
    schemaVersion: buildMeta.schemaVersion,
    minReadableSchemaVersion: buildMeta.minReadableSchemaVersion,
    maxReadableSchemaVersion: buildMeta.maxReadableSchemaVersion,
    schemaCompatibility: buildMeta.schemaCompatibility,
    releaseFormatVersion: buildMeta.releaseFormatVersion,
  }))
  .digest("hex")
  .slice(0, 16);

writeFileSync(join(distDir, "build-meta.json"), JSON.stringify(buildMeta, null, 2));
console.log("[build-identity]", JSON.stringify(buildMeta));
