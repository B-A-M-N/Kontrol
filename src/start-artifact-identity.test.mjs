// P0 regression: `npm start` in a source checkout must never launch a stale
// dist/ projection. scripts/start.mjs resolves the artifact explicitly from
// the atomic build result / committed projection / identity-verified dist and
// REFUSES anything whose build identity does not match the checkout. Each
// case stages a fixture checkout and drives the real resolver.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..");

function stageCheckout({ withGit = true, head = "3c5d57caudit0000000000000000000000000000" } = {}) {
  const checkout = mkdtempSync(join(tmpdir(), "kontrol-start-id-"));
  mkdirSync(join(checkout, "src"), { recursive: true });
  writeFileSync(join(checkout, "src", "cli.ts"), "// fixture\n");
  if (withGit) {
    // A .git directory is enough for isSourceCheckout(); gitHead() is
    // injected per-case so no real repo is needed.
    mkdirSync(join(checkout, ".git"), { recursive: true });
  }
  return checkout;
}

function stageRelease(checkout, { buildId, gitSha, gitDirty = 0 }) {
  const release = join(checkout, "releases", buildId);
  mkdirSync(release, { recursive: true });
  writeFileSync(join(release, "cli.js"), "#!/usr/bin/env node\n");
  writeFileSync(join(release, "build-meta.json"), `${JSON.stringify({ buildId, gitSha, gitDirty, version: "0.0.0-test" })}\n`);
  return release;
}

function stageDist(checkout, meta) {
  const dist = join(checkout, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "cli.js"), "#!/usr/bin/env node\n");
  writeFileSync(join(dist, "build-meta.json"), `${JSON.stringify(meta)}\n`);
  return dist;
}

function resolveIn(checkout, options = {}) {
  const callOptions = {
    sourceCheckout: true,
    root: checkout,
    gitHead: options.head ?? "3c5d57caudit0000000000000000000000000000",
    allowDirty: options.allowDirty === true,
  };
  const script = [
    "import { resolveStartArtifact } from",
    `  ${JSON.stringify(pathToFileURL(join(repoRoot, "scripts", "start.mjs")).href)};`,
    `process.stdout.write(JSON.stringify(resolveStartArtifact(${JSON.stringify(callOptions)})));`,
  ].join("\n");
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  if (options.buildResultPath !== undefined) env.KONTROL_BUILD_RESULT_PATH = options.buildResultPath;
  const out = execFileSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    { cwd: repoRoot, env, encoding: "utf8" },
  );
  return JSON.parse(out.trim());
}

// 1. Atomic build result present: its artifactPath wins and its identity is
//    verified against the release's build-meta.json.
{
  const checkout = stageCheckout();
  const release = stageRelease(checkout, { buildId: "aaaaaaaaaaaaaaaa", gitSha: "f".repeat(40) });
  writeFileSync(join(checkout, ".kontrol-build-result.json"), `${JSON.stringify({ buildId: "aaaaaaaaaaaaaaaa", artifactPath: release })}\n`);
  const resolved = resolveIn(checkout);
  assert.equal(resolved.refusal, undefined, "build result path must resolve");
  assert.equal(resolved.artifactPath, realpathSync(release));
  assert.equal(resolved.buildId, "aaaaaaaaaaaaaaaa");
  rmSync(checkout, { recursive: true, force: true });
}

// 2. Build result naming a MISSING artifact must be refused, not fallen
//    through to dist/.
{
  const checkout = stageCheckout();
  writeFileSync(
    join(checkout, ".kontrol-build-result.json"),
    `${JSON.stringify({ buildId: "bbbbbbbbbbbbbbbb", artifactPath: join(checkout, "releases", "gone") })}\n`,
  );
  stageDist(checkout, { buildId: "cccccccccccccccc", gitSha: "f".repeat(40) });
  const resolved = resolveIn(checkout);
  assert.ok(resolved.refusal, "missing artifact from build result must refuse");
  assert.match(resolved.reason, /no longer exists/);
  rmSync(checkout, { recursive: true, force: true });
}

// 3. Identity mismatch between the build result and the release directory
//    must refuse.
{
  const checkout = stageCheckout();
  const release = stageRelease(checkout, { buildId: "dddddddddddddddd", gitSha: "f".repeat(40) });
  writeFileSync(
    join(checkout, ".kontrol-build-result.json"),
    `${JSON.stringify({ buildId: "eeeeeeeeeeeeeeee", artifactPath: release })}\n`,
  );
  const resolved = resolveIn(checkout);
  assert.ok(resolved.refusal, "build-id mismatch must refuse");
  assert.match(resolved.reason, /does not match artifact/);
  rmSync(checkout, { recursive: true, force: true });
}

// 4. THE core regression: a regular dist/ built from a DIFFERENT git SHA is
//    stale and must never launch.
{
  const checkout = stageCheckout();
  const head = "3c5d57caudit0000000000000000000000000000";
  stageDist(checkout, { buildId: "d063391stale0000", gitSha: "d06339148a2786e789429a994e7d40f39682097c", gitDirty: 0 });
  const resolved = resolveIn(checkout, { head });
  assert.ok(resolved.refusal, "stale dist must be refused");
  assert.match(resolved.reason, /stale projection/);
  assert.match(resolved.reason, /npm run build/, "refusal must name the remediation");
  rmSync(checkout, { recursive: true, force: true });
}

// 5. A dist/ matching HEAD is acceptable when no build result exists.
{
  const checkout = stageCheckout();
  const head = "3c5d57caudit0000000000000000000000000000";
  stageDist(checkout, { buildId: "ffffffffffffffff", gitSha: head, gitDirty: 0 });
  const resolved = resolveIn(checkout, { head });
  assert.equal(resolved.refusal, undefined, "dist matching HEAD must resolve");
  assert.equal(resolved.buildId, "ffffffffffffffff");
  rmSync(checkout, { recursive: true, force: true });
}

// 6. A dist/ built from a dirty checkout is refused for release semantics
//    unless explicitly allowed.
{
  const checkout = stageCheckout();
  const head = "3c5d57caudit0000000000000000000000000000";
  stageDist(checkout, { buildId: "1111111111111111", gitSha: head, gitDirty: 54 });
  const refused = resolveIn(checkout, { head });
  assert.ok(refused.refusal, "dirty-built dist must refuse by default");
  assert.match(refused.reason, /dirty checkout/);
  const allowed = resolveIn(checkout, { head, allowDirty: true });
  assert.equal(allowed.refusal, undefined, "explicit allowDirty may launch a dirty-built dist");
  rmSync(checkout, { recursive: true, force: true });
}

// 7. dist/ as a committed symlink into releases/ is trusted.
{
  const checkout = stageCheckout();
  const release = stageRelease(checkout, { buildId: "2222222222222222", gitSha: "f".repeat(40) });
  symlinkSync(release, join(checkout, "dist"), "dir");
  const resolved = resolveIn(checkout);
  assert.equal(resolved.refusal, undefined, "committed dist symlink must resolve");
  assert.equal(resolved.artifactPath, realpathSync(release));
  assert.equal(resolved.buildId, "2222222222222222");
  rmSync(checkout, { recursive: true, force: true });
}

// 8. No artifact at all must refuse with remediation.
{
  const checkout = stageCheckout();
  const resolved = resolveIn(checkout);
  assert.ok(resolved.refusal, "missing artifact must refuse");
  assert.match(resolved.reason, /No built artifact found/);
  rmSync(checkout, { recursive: true, force: true });
}

// 9. End to end through the real launcher: a dirty-built dist makes `npm
//    start` refuse WITHOUT spawning a server (resolve-only probe).
{
  const checkout = stageCheckout();
  mkdirSync(join(checkout, "scripts", "lib"), { recursive: true });
  copyFileSync(join(repoRoot, "scripts", "start.mjs"), join(checkout, "scripts", "start.mjs"));
  copyFileSync(join(repoRoot, "scripts", "lib", "active-generation.mjs"), join(checkout, "scripts", "lib", "active-generation.mjs"));
  stageDist(checkout, { buildId: "d063391dirty000", gitSha: "0".repeat(40), gitDirty: 1 });
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(
    process.execPath,
    [realpathSync(join(checkout, "scripts", "start.mjs"))],
    {
      cwd: checkout,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        KONTROL_START_RESOLVE_ONLY: "true",
        // Isolate the fixture from this checkout's real build result.
        KONTROL_BUILD_RESULT_PATH: join(checkout, "no-build-result.json"),
      },
      timeout: 15_000,
    },
  );
  assert.equal(result.status, 1, `dirty-built dist must exit 1, got ${result.status}`);
  assert.match(result.stderr ?? "", /dirty checkout/, "refusal must explain the dirty artifact");
  rmSync(checkout, { recursive: true, force: true });
}

// 10. P0 regression: stale regular checkout dist/ + live systemd service.json &
//     server.identity.json + stale tmux generation.json from another root.
//     `bin/kontrol.mjs` MUST execute build B from the live systemd deployment
//     and ignore both stale dist/ and the stale tmux generation.json.
{
  const checkout = stageCheckout();
  const stateDir = join(checkout, "state");
  mkdirSync(join(checkout, "bin"), { recursive: true });
  mkdirSync(join(checkout, "scripts", "lib"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  copyFileSync(join(repoRoot, "bin", "kontrol.mjs"), join(checkout, "bin", "kontrol.mjs"));
  copyFileSync(join(repoRoot, "scripts", "lib", "active-generation.mjs"), join(checkout, "scripts", "lib", "active-generation.mjs"));

  // Stale regular checkout dist/ (old build A)
  stageDist(checkout, { buildId: "stale-dist-build-a", gitSha: "1".repeat(40), gitDirty: 0 });
  // Stale historical tmux generation.json from another artifact root
  const staleTmuxRelease = stageRelease(checkout, { buildId: "stale-tmux-45d71b", gitSha: "2".repeat(40) });
  writeFileSync(join(stateDir, "generation.json"), `${JSON.stringify({
    status: "active",
    generationId: "gen-old-nov5",
    activeBuildId: "stale-tmux-45d71b",
    artifactPath: staleTmuxRelease,
  })}\n`);

  // Live systemd deployment build B under stateDir/releases/build-b
  const deployedRelease = join(stateDir, "releases", "build-b-live");
  mkdirSync(deployedRelease, { recursive: true });
  writeFileSync(join(deployedRelease, "cli.js"), "#!/usr/bin/env node\nconsole.log('EXECUTED:build-b-live');\n");
  writeFileSync(join(deployedRelease, "build-meta.json"), `${JSON.stringify({
    buildId: "build-b-live",
    gitSha: "3".repeat(40),
    gitDirty: 0,
    version: "1.0.4",
  })}\n`);
  writeFileSync(join(stateDir, "service.json"), `${JSON.stringify({
    buildId: "build-b-live",
    artifactPath: deployedRelease,
    deploymentId: "dep-live-b",
  })}\n`);
  writeFileSync(join(stateDir, "server.identity.json"), `${JSON.stringify({
    pid: process.pid,
    processStartTime: "started:2026-11-22T00:00:00.000Z",
    instanceId: "srv_test_live",
    buildId: "build-b-live",
    buildSha: "3".repeat(40),
    buildDirty: 0,
    startedAt: "2026-11-22T00:00:00.000Z",
    command: "node cli.js serve",
    artifactPath: deployedRelease,
  })}\n`);

  const { spawnSync } = await import("node:child_process");
  const resolvedOut = spawnSync(process.execPath, [join(checkout, "bin", "kontrol.mjs")], {
    cwd: checkout,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      KONTROL_STATE_DIR: stateDir,
      KONTROL_CLI_RESOLVE_ONLY: "true",
    },
    timeout: 15_000,
  });
  assert.equal(resolvedOut.status, 0, `bin/kontrol.mjs resolve-only failed: ${resolvedOut.stderr}`);
  const parsed = JSON.parse(resolvedOut.stdout.trim());
  assert.equal(parsed.mode, "source_checkout");
  assert.equal(parsed.source, "live_systemd");
  assert.equal(parsed.buildId, "build-b-live");
  assert.equal(parsed.artifactPath, realpathSync(deployedRelease));
  assert.equal(parsed.ignoredGenerationTrack, staleTmuxRelease, "stale tmux generation.json must be ignored when live systemd owns another track");

  // Also execute end-to-end (without resolve-only) and verify build-b-live's cli.js ran!
  const execOut = spawnSync(process.execPath, [join(checkout, "bin", "kontrol.mjs"), "version"], {
    cwd: checkout,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      KONTROL_STATE_DIR: stateDir,
    },
    timeout: 15_000,
  });
  assert.equal(execOut.status, 0, `bin/kontrol.mjs exec failed: ${execOut.stderr}`);
  assert.match(execOut.stdout, /EXECUTED:build-b-live/);
  rmSync(checkout, { recursive: true, force: true });
}

// 11. P0 regression: committed service.json (even when server is stopped) must
//     still beat a stale tmux generation.json and a stale checkout dist/.
{
  const checkout = stageCheckout();
  const stateDir = join(checkout, "state");
  mkdirSync(join(checkout, "bin"), { recursive: true });
  mkdirSync(join(checkout, "scripts", "lib"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  copyFileSync(join(repoRoot, "bin", "kontrol.mjs"), join(checkout, "bin", "kontrol.mjs"));
  copyFileSync(join(repoRoot, "scripts", "lib", "active-generation.mjs"), join(checkout, "scripts", "lib", "active-generation.mjs"));

  stageDist(checkout, { buildId: "stale-dist-build-a", gitSha: "1".repeat(40), gitDirty: 0 });
  const staleTmuxRelease = stageRelease(checkout, { buildId: "stale-tmux-45d71b", gitSha: "2".repeat(40) });
  writeFileSync(join(stateDir, "generation.json"), `${JSON.stringify({
    status: "active",
    activeBuildId: "stale-tmux-45d71b",
    artifactPath: staleTmuxRelease,
  })}\n`);
  const deployedRelease = join(stateDir, "releases", "build-c-committed");
  mkdirSync(deployedRelease, { recursive: true });
  writeFileSync(join(deployedRelease, "cli.js"), "#!/usr/bin/env node\n");
  writeFileSync(join(deployedRelease, "build-meta.json"), `${JSON.stringify({
    buildId: "build-c-committed",
    gitSha: "4".repeat(40),
    gitDirty: 0,
  })}\n`);
  writeFileSync(join(stateDir, "service.json"), `${JSON.stringify({
    buildId: "build-c-committed",
    artifactPath: deployedRelease,
  })}\n`);

  const { spawnSync } = await import("node:child_process");
  const resolvedOut = spawnSync(process.execPath, [join(checkout, "bin", "kontrol.mjs")], {
    cwd: checkout,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      KONTROL_STATE_DIR: stateDir,
      KONTROL_CLI_RESOLVE_ONLY: "true",
    },
    timeout: 15_000,
  });
  assert.equal(resolvedOut.status, 0, resolvedOut.stderr);
  const parsed = JSON.parse(resolvedOut.stdout.trim());
  assert.equal(parsed.source, "committed_service");
  assert.equal(parsed.buildId, "build-c-committed");
  assert.equal(parsed.artifactPath, realpathSync(deployedRelease));
  rmSync(checkout, { recursive: true, force: true });
}

console.log("start-artifact-identity.test.mjs: build→start identity regression suite passed");
