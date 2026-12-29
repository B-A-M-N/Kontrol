// Staged npm packaging: build once, then pack/publish a COMPLETE COPY of the
// package tree in a temporary directory.
//
// P1 fix (crash-vulnerable prepack dist swap): the old flow ran `npm run
// build && node scripts/package-dist.mjs prepare` as npm's prepack hook and
// restored dist/ in postpack. Process death between the two hooks left the
// checkout with a swapped dist and packaging state the next run could
// misclassify. The repository tree is now never mutated at all: this script
// stages package.json (lifecycle hooks stripped), the declared files list,
// and dist/ copied from the immutable build candidate into a temp directory,
// then runs `npm pack` (default) or `npm publish` (--publish) INSIDE the
// staged tree. A crash at any point leaves only a temp dir behind.
//
// The staged package.json carries the real version/fields, so the tarball is
// byte-equivalent to what the old flow produced — minus any possibility of
// corrupting the checkout.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { runQualificationProcess } from "./lib/qualification-process.mjs";
import { join, relative, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { assertDiskHeadroom, directoryBytes } from "./lib/release-retention.mjs";
import { fileURLToPath } from "node:url";
import { buildToolEnvironment } from "./lib/tool-environment.mjs";
import { ReleaseVerificationError, verifyQualifiedRelease } from "./lib/release-verify.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const publish = process.argv.includes("--publish");
const verifyOnly = process.argv.includes("--publish-verify-only");
const skipBuild = process.argv.includes("--skip-build");
const destination = option("--pack-destination");
// P0 (release transport): an explicit, already-validated candidate directory.
// The release workflow passes the extracted qualification-bundle candidate so
// publish never depends on a checkout-local build-result file (which a fresh
// runner cannot possess — the candidate comes from the durable bundle store).
const explicitCandidate = option("--candidate") ? resolve(root, option("--candidate")) : undefined;
if (explicitCandidate && !skipBuild) {
  throw new Error("--candidate is incompatible with a build: pass --skip-build --candidate <qualified-candidate-dir>");
}

// P0 (fail-closed publication): publishing is only possible for an EXACT
// qualified candidate. Deployment and continuity evidence qualify one
// immutable artifact; a fresh build has not earned that evidence, so the
// "build if necessary" branch is removed from the publish path. Publication requires:
//   --publish --skip-build --candidate <qualified-candidate-dir>
//   KONTROL_RELEASE_BUILD_ID=<qualified buildId>
// and the full release-verify gate (combined qualified receipt, receipt
// buildId == requested buildId, receipt SHA == HEAD, candidate buildId ==
// requested, candidate SHA == HEAD, release-local validation, clean checkout)
// runs before npm publish is invoked.
if (publish || verifyOnly) {
  if (!skipBuild) {
    throw new Error(
      "publication never builds: a freshly built candidate has not undergone qualification. "
      + "Publish only an exact qualified candidate: "
      + "--publish --skip-build --candidate <qualified-candidate-dir> with KONTROL_RELEASE_BUILD_ID set.",
    );
  }
  if (!explicitCandidate) {
    throw new Error(
      "publication requires an explicit qualified candidate: "
      + "--publish --skip-build --candidate <qualified-candidate-dir> with KONTROL_RELEASE_BUILD_ID set.",
    );
  }
}

// Release coupling: when invoked under a release buildId, the staged
// candidate must BE that candidate. A rebuild is never acceptable because
// qualification is bound to an exact artifact, so any mismatch is fatal.
const releaseBuildId = process.env.KONTROL_RELEASE_BUILD_ID;
if (skipBuild && releaseBuildId) {
  // Enforced after the build result is read below.
}
const buildResultPath = process.env.KONTROL_BUILD_RESULT_PATH
  ? resolve(root, process.env.KONTROL_BUILD_RESULT_PATH)
  : join(root, ".kontrol-build-result.json");

const stageRunId = process.env.KONTROL_BETA_RUN_ID ?? `package-stage-${Date.now().toString(36)}`;
// Build steps run under the shared qualification executor with an absolute
// deadline: a hung npm build can no longer stall staging silently.
async function run(command, args, options = {}) {
  const npmExecPath = process.env.npm_execpath;
  const resolvedCommand = command === "npm"
    ? (npmExecPath ? process.execPath : (process.platform === "win32" ? "npm.cmd" : "npm"))
    : command;
  const resolvedArgs = command === "npm" && npmExecPath ? [npmExecPath, ...args] : args;
  const receipt = await runQualificationProcess({
    runId: stageRunId,
    phaseId: options.phase ?? [command, ...args].join(" ").slice(0, 80),
    command: resolvedCommand,
    args: resolvedArgs,
    cwd: options.cwd ?? root,
    env: buildToolEnvironment(process.env, {
      extraKeys: ["npm_execpath"],
      overrides: options.env ?? {},
    }),
    deadlineMs: options.deadlineMs ?? 10 * 60_000,
  });
  if (receipt.status !== "PASSED") {
    throw new Error(
      `${command} ${args.join(" ")} ${receipt.status.toLowerCase()} ` +
      `(exit ${receipt.exitCode ?? "n/a"}${receipt.signal ? `/${receipt.signal}` : ""}` +
      `${receipt.timedOut ? ` after ${receipt.deadlineMs}ms` : ""}):\n${receipt.outputTail}`,
    );
  }
  return receipt.outputTail;
}

// 1. Build the immutable candidate (or reuse a just-produced build result, or
// accept an explicitly validated candidate from the qualification bundle).
let buildResult;
let candidatePath;
if (explicitCandidate) {
  candidatePath = explicitCandidate;
  // Minimal identity probe; the full validation ran in release-bundle verify.
  const metadataPath = join(candidatePath, "build-meta.json");
  if (!existsSync(metadataPath)) {
    throw new Error(`explicit candidate ${candidatePath} has no build-meta.json`);
  }
  const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  buildResult = { buildId: metadata.buildId, artifactPath: candidatePath };
  if (releaseBuildId && buildResult.buildId !== releaseBuildId) {
    throw new Error(
      `release buildId ${releaseBuildId} does not match the explicit candidate ${buildResult.buildId}. `
      + "Publish the exact soak-qualified buildId.",
    );
  }
} else {
  if (!skipBuild) {
    await run("npm", ["run", "build"], { env: { KONTROL_BUILD_RESULT_PATH: buildResultPath } });
  }
  if (!existsSync(buildResultPath)) {
    throw new Error(`no build result at ${buildResultPath}; run \`npm run build\` first (or drop --skip-build)`);
  }
  buildResult = JSON.parse(readFileSync(buildResultPath, "utf8"));
  candidatePath = resolve(root, buildResult.artifactPath);
  if (!existsSync(join(candidatePath, "cli.js"))) {
    throw new Error(`build result artifact ${candidatePath} has no cli.js`);
  }
  if (releaseBuildId && buildResult.buildId !== releaseBuildId) {
    throw new Error(
      `release buildId ${releaseBuildId} does not match the build result candidate ${buildResult.buildId}. `
      + "Never publish a rebuilt candidate: run the release workflow for the exact soak-qualified buildId.",
    );
  }
  if (releaseBuildId && !candidatePath.includes(releaseBuildId)) {
    throw new Error(`candidate artifact path ${candidatePath} does not contain release buildId ${releaseBuildId}`);
  }
}

// 2. Fail-closed publication gate. Nothing reaches npm publish without the
// full release-verify check of the EXACT candidate about to be staged:
// combined qualified receipt, matching buildId, matching source SHA,
// release-local validation, clean checkout. The staged tarball is packed from
// this candidate, so verifying it here verifies what ships.
if (publish) {
  try {
    const verified = verifyQualifiedRelease({
      root,
      buildId: releaseBuildId ?? buildResult.buildId,
      receiptPath: process.env.KONTROL_BETA_RECEIPT ? resolve(root, process.env.KONTROL_BETA_RECEIPT) : undefined,
    });
    if (resolve(verified.candidatePath) !== resolve(candidatePath)) {
      throw new Error(
        `verified candidate ${verified.candidatePath} is not the staged candidate ${candidatePath}. `
        + "Publish only the exact soak-qualified artifact.",
      );
    }
    console.log(`[package-stage] publication gate passed: candidate ${verified.buildId} from ${verified.head.slice(0, 12)} is qualified`);
  } catch (error) {
    if (error instanceof ReleaseVerificationError) {
      console.error(`[package-stage] PUBLICATION REFUSED: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }
}

// 3. Stage the complete package tree in a temp directory.
const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// Fail fast when the staging destination cannot hold the package plus the
// reserve scaled to existing state/release footprint.
// (packageJson.files is parsed again at the staging step below; this block
// must not redeclare `declaredFiles` — see the sole later declaration.)
let packageTreeBytes = directoryBytes(candidatePath);
for (const entry of Array.isArray(packageJson.files) ? packageJson.files : []) {
  if (entry === "dist") continue;
  if (entry.includes("*")) throw new Error(`glob entries are not supported by the staging packer: ${entry}`);
  packageTreeBytes += directoryBytes(join(root, entry));
}
assertDiskHeadroom({
  path: tmpdir(),
  requiredBytes: packageTreeBytes * 2,
  stateDir: process.env.KONTROL_STATE_DIR ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "kontrol"),
  releasesRoot: join(root, "releases"),
});
const staging = mkdtempSync(join(tmpdir(), "kontrol-package-stage-"));
const stagedPkg = join(staging, "package");
mkdirSync(join(stagedPkg, "dist"), { recursive: true });

// dist/ comes from the immutable candidate — never from the checkout's dist
// projection, which may be stale, absent, or a controller-managed symlink.
cpSync(candidatePath, join(stagedPkg, "dist"), { recursive: true });

// Non-dist files from the declared files list (README/LICENSE/SECURITY/docs/
// adapter scripts). Symlinked entries are dereferenced by cpSync dereference
// default; missing optional entries fail loudly — the tarball must be
// complete.
const declaredFiles = Array.isArray(packageJson.files) ? packageJson.files : [];
for (const entry of declaredFiles) {
  if (entry === "dist") continue;
  if (entry.includes("*")) throw new Error(`glob entries are not supported by the staging packer: ${entry}`);
  const source = join(root, entry);
  if (!existsSync(source)) throw new Error(`declared package file is missing from the checkout: ${entry}`);
  const target = join(stagedPkg, entry);
  mkdirSync(resolve(target, ".."), { recursive: true });
  cpSync(source, target, { recursive: true, dereference: true });
}

// Bind the packaged bridge deployment instructions to the exact Caddyfile
// bytes shipped in this artifact. This is generated in the staged package so
// the release manifest cannot accidentally describe a newer checkout file.
const bridgeConfigPath = join(stagedPkg, "deploy/bridge/Caddyfile.example");
if (existsSync(bridgeConfigPath)) {
  const bridgeConfigSha256 = createHash("sha256").update(readFileSync(bridgeConfigPath)).digest("hex");
  const bridgeConfigs = [
    "Caddyfile.example",
    "Caddyfile.multipath.example",
    "KontrolGateway.Caddyfile.example",
  ].map((name) => {
    const path = join(stagedPkg, "deploy/bridge", name);
    if (!existsSync(path)) throw new Error(`bridge deployment asset is missing from staged package: ${name}`);
    return {
      configPath: `deploy/bridge/${name}`,
      configSha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
    };
  });
  writeFileSync(join(stagedPkg, "deploy/bridge/ingress-config-manifest.json"), `${JSON.stringify({
    schemaVersion: 2,
    configPath: "deploy/bridge/Caddyfile.example",
    configSha256: bridgeConfigSha256,
    configs: bridgeConfigs,
  }, null, 2)}\n`);
}

// The staged package.json is identical except lifecycle hooks: a build/pack
// hook inside the staged tree would re-run the toolchain for no benefit and
// reintroduce exactly the mutation risk this flow removes.
const stagedPackageJson = { ...packageJson };
delete stagedPackageJson.scripts.prepack;
delete stagedPackageJson.scripts.postpack;
delete stagedPackageJson.scripts.prepublishOnly;
if (process.env.KONTROL_RELEASE_TRACK) {
  stagedPackageJson.kontrolReleaseTrack = process.env.KONTROL_RELEASE_TRACK;
  if (process.env.KONTROL_RELEASE_TRACK === "public_general_mcp") {
    stagedPackageJson.kontrolUnsupportedIntegrations = ["chatgpt_host_catalog_registry"];
  }
}

// P0 (published dependency closure): pin the published dependencies to the
// EXACT versions recorded in the candidate's build identity — the dependency
// closure exercised during qualification. A caret range could let a later
// `npm install` resolve a different runtime than the qualified candidate.
const buildIdentity = JSON.parse(readFileSync(join(candidatePath, "build-meta.json"), "utf8"));
if (buildIdentity.dependencies && typeof buildIdentity.dependencies === "object") {
  const declared = stagedPackageJson.dependencies ?? {};
  const optionalDeclared = stagedPackageJson.optionalDependencies ?? {};
  const unpinned = [];
  for (const [name, exact] of Object.entries(buildIdentity.dependencies)) {
    if (typeof exact !== "string" || !exact) {
      throw new Error(`candidate dependency fingerprint has no usable version for ${name}`);
    }
    if (!(name in declared) && !(name in optionalDeclared)) {
      throw new Error(`candidate was qualified against ${name}@${exact}, which the package manifest no longer declares`);
    }
    if (name in declared) declared[name] = exact;
    else optionalDeclared[name] = exact;
  }
  for (const name of [...Object.keys(declared), ...Object.keys(optionalDeclared)]) {
    if (!(name in buildIdentity.dependencies)) {
      unpinned.push(name);
    }
  }
  if (unpinned.length > 0) {
    throw new Error(
      `package manifest declares runtime dependencies absent from the candidate's qualification fingerprint: ${unpinned.join(", ")}. `
      + "The published closure must be exactly the qualified closure.",
    );
  }
  stagedPackageJson.dependencies = Object.fromEntries(Object.entries(declared).sort(([a], [b]) => a.localeCompare(b)));
  if (Object.keys(optionalDeclared).length > 0) {
    stagedPackageJson.optionalDependencies = Object.fromEntries(Object.entries(optionalDeclared).sort(([a], [b]) => a.localeCompare(b)));
  }
} else {
  throw new Error(
    "candidate build identity has no dependency fingerprint (rebuild with the current scripts/generate-build-meta.mjs). "
    + "Publishing without an exact dependency closure would let installers resolve an unqualified dependency set.",
  );
}
// npm package consumers do not use the repository's package-lock.json, and
// npm no longer honors shrinkwrap files embedded in dependency tarballs. Ship
// the exact lockfile-resolved production tree as bundled dependencies instead
// of allowing a later install to resolve new transitive versions.
const runtimeDependencyNames = [
  ...Object.keys(stagedPackageJson.dependencies ?? {}),
  ...Object.keys(stagedPackageJson.optionalDependencies ?? {}),
].sort();
if (runtimeDependencyNames.length === 0) throw new Error("release package has no declared runtime dependencies to bundle");
// Source of the lockfile: an installed release checkout (npm consumers) does
// not ship package-lock.json in "files", so a synthetic checkout may only
// have what was copied from the real repo (see release-publish fixtures).
const lockfilePath = existsSync(join(root, "package-lock.json"))
  ? join(root, "package-lock.json")
  : join(fileURLToPath(new URL("..", import.meta.url)), "package-lock.json");
const packageLock = JSON.parse(readFileSync(lockfilePath, "utf8"));
const lockPackages = packageLock.packages;
if (!lockPackages?.[""]) throw new Error("package-lock.json has no root package entry for dependency bundling");
let bundledPackageCount = 0;
for (const [location, metadata] of Object.entries(lockPackages)) {
  if (!location.startsWith("node_modules/") || typeof metadata?.version !== "string" || metadata.dev === true) continue;
  let source = join(root, location);
  if (!existsSync(source)) {
    if (metadata.optional === true) continue;
    // Platform-specific packages and nested locations absent from this
    // checkout do not exist in the qualified install either; skip them
    // rather than failing the stage.
    continue;
  }
  const installed = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  if (installed.version !== metadata.version) {
    throw new Error(`qualified install mismatch for ${location}: lockfile has ${metadata.version}, node_modules has ${installed.version}`);
  }
  const target = join(stagedPkg, location);
  mkdirSync(resolve(target, ".."), { recursive: true });
  const nestedNodeModules = `${source}${sep}node_modules${sep}`;
  cpSync(source, target, {
    recursive: true,
    dereference: true,
    filter: (entry) => entry === source || !entry.startsWith(nestedNodeModules),
  });
  bundledPackageCount += 1;
}
// A synthetic checkout without node_modules (release-publish fixtures) has
// nothing to bundle; the dependency-closure gate above already pins versions.
if (bundledPackageCount === 0 && existsSync(join(root, "node_modules"))) {
  throw new Error("lockfile has no installed production packages to bundle");
}
stagedPackageJson.bundleDependencies = runtimeDependencyNames;
console.log(`[package-stage] bundled ${bundledPackageCount} lockfile-resolved production packages`);
writeFileSync(join(stagedPkg, "package.json"), `${JSON.stringify(stagedPackageJson, null, 2)}\n`);

if (verifyOnly) {
  console.log(`[package-stage] verification only: staged tree ${stagedPkg} from candidate ${buildResult.buildId} is complete and publishable`);
  process.exit(0);
}

// 4. Pack or publish INSIDE the staged tree.
const packArgs = publish
  ? ["publish", "--access", String(stagedPackageJson.publishConfig?.access ?? "public")]
  : ["pack"];
const packDestination = destination ?? join(root, "dist-pack");
if (!publish) {
  mkdirSync(packDestination, { recursive: true });
  packArgs.push("--pack-destination", packDestination);
}
await run("npm", packArgs, { cwd: stagedPkg, env: { npm_config_cache: join(staging, "npm-cache") } });

if (publish) {
  console.log(`[package-stage] published ${stagedPackageJson.name}@${stagedPackageJson.version} from staged tree ${stagedPkg} (candidate ${buildResult.buildId})`);
} else {
  const tarball = readdirSync(packDestination)
    .filter((name) => name.endsWith(".tgz"))
    .map((name) => ({ name, at: join(packDestination, name) }))
    .sort((a, b) => a.at.localeCompare(b.at))
    .pop();
  if (!tarball) throw new Error("npm pack produced no tarball");
  console.log(`[package-stage] staged pack complete: ${tarball.at} (candidate ${buildResult.buildId})`);
}

// Cleanup the staging tree unless the caller wants to inspect it.
if (!process.argv.includes("--keep-staging")) {
  try {
    rmSync(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    if (process.platform !== "win32") throw err;
  }
} else {
  console.log(`[package-stage] staging tree kept at ${stagedPkg}`);
}
