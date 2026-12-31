import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { testHarnessEnvironment } from "../scripts/lib/tool-environment.mjs";
import { resolveNpmCommand } from "../scripts/lib/npm-command.mjs";
import { formatRedactedOutputTail, runQualificationProcess } from "../scripts/lib/qualification-process.mjs";
import { startInstalledServer, postMcpBounded } from "../scripts/lib/installed-process-harness.mjs";
import { cleanupPreservingPrimaryError } from "../scripts/lib/temp-cleanup.mjs";

const root = process.cwd();
const rawTmp = mkdtempSync(join(tmpdir(), "kontrol-package-"));
const tmp = typeof realpathSync.native === "function" ? realpathSync.native(rawTmp) : realpathSync(rawTmp);
const packageRunId = process.env.KONTROL_BETA_RUN_ID ?? `package-release-${Date.now().toString(36)}`;

async function runPhase(name, fn) {
  const startedAt = Date.now();
  console.log(`[package-release] ${name} START`);
  const result = await fn();
  console.log(`[package-release] ${name} PASS ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  return result;
}

function systemdQuoteForTest(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

let primaryError = null;
try {
  // P1: packaging must come from the staged packer, which builds the
  // immutable candidate and packs a temp copy of the package tree. A plain
  // `npm pack` here would tar up the checkout's dist/ projection, which may
  // be stale, absent, or a controller-managed symlink (the exact
  // crash-vulnerability this flow replaced).
  await runPhase("stage", async () => {
    const receipt = await runQualificationProcess({
      runId: packageRunId,
      phaseId: "package-release-stage",
      command: process.execPath,
      args: [join(root, "scripts", "package-stage.mjs"), "--pack-destination", tmp],
      cwd: root,
      env: testHarnessEnvironment(process.env, { extraKeys: ["npm_execpath"], overrides: { npm_config_cache: join(tmp, "npm-cache") } }),
      deadlineMs: 15 * 60_000,
    });
    if (receipt.status !== "PASSED") {
      const cleanup = receipt.cleanupVerified ? "" : ` cleanupFailures=${JSON.stringify(receipt.cleanupFailures)}`;
      throw new Error(
        `package-stage ${receipt.status} (exit=${receipt.exitCode ?? "n/a"}, signal=${receipt.signal ?? "none"}${cleanup}):\n` +
        formatRedactedOutputTail(receipt.outputTail),
      );
    }
  });
  const packedFilename = readdirSync(tmp).find((name) => name.endsWith(".tgz"));
  assert.ok(packedFilename, "staged pack did not create a tarball");

  const tarball = join(tmp, packedFilename);
  extractTgz(tarball, tmp);
  const pkg = join(tmp, "package");
  const packedPackageJson = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
  assert.equal(packedPackageJson.name, "@b-a-m-n/kontrol", "package name changed unexpectedly");
  assert.equal(packedPackageJson.main, "dist/server.js", "package main must point at built server output");
  assert.equal(packedPackageJson.bin?.kontrol, "bin/kontrol.mjs", "kontrol bin must point at stable CLI launcher");
  assert.ok(existsSync(join(pkg, "bin/kontrol.mjs")), "packed package is missing bin/kontrol.mjs");
  assert.ok(existsSync(join(pkg, "scripts/lib/active-generation.mjs")), "packed package is missing scripts/lib/active-generation.mjs");
  assert.ok(existsSync(join(pkg, "dist/server.js")), "packed package is missing dist/server.js");
  assert.ok(existsSync(join(pkg, "dist/cli.js")), "packed package is missing dist/cli.js");
  assert.ok(existsSync(join(pkg, "dist/acp-worker-token.mjs")), "packed package is missing dist/acp-worker-token.mjs");
  assert.ok(existsSync(join(pkg, "dist/service.js")), "packed package is missing compiled service lifecycle code");
  const packagedBridgeConfig = readFileSync(join(pkg, "deploy/bridge/Caddyfile.example"));
  assert.deepEqual(
    packagedBridgeConfig,
    readFileSync(join(root, "deploy/bridge/Caddyfile.example")),
    "packed release must carry the exact audited bridge configuration",
  );
  const bridgeManifest = JSON.parse(readFileSync(join(pkg, "deploy/bridge/ingress-config-manifest.json"), "utf8"));
  assert.equal(bridgeManifest.schemaVersion, 2);
  assert.equal(bridgeManifest.configPath, "deploy/bridge/Caddyfile.example");
  assert.equal(
    bridgeManifest.configSha256,
    createHash("sha256").update(packagedBridgeConfig).digest("hex"),
    "packaged bridge manifest must hash the exact included config bytes",
  );
  for (const name of ["Caddyfile.multipath.example", "KontrolGateway.Caddyfile.example"]) {
    const packaged = readFileSync(join(pkg, "deploy/bridge", name));
    assert.deepEqual(packaged, readFileSync(join(root, "deploy/bridge", name)), `packed release must carry ${name}`);
    const receipt = bridgeManifest.configs?.find((entry) => entry.configPath === `deploy/bridge/${name}`);
    assert.equal(receipt?.configSha256, createHash("sha256").update(packaged).digest("hex"), `release manifest must bind ${name}`);
  }
  assert.equal(
    existsSync(join(pkg, "scripts/kontrol-user-service.sh")),
    false,
    "checkout-only service wrappers must not be required by the installed package",
  );
  assert.equal(
    existsSync(join(pkg, "scripts/kontrol-acp-crush-adapter.service")),
    false,
    "fixed-path systemd units must not ship until service install generation exists",
  );
  assertUserFacingBranding(pkg);

  // Verify the artifact as an installed product, not only as an extracted
  // tarball. This catches missing runtime files and package-relative imports
  // that the checkout's node_modules symlink would otherwise hide.
  const installPrefix = join(tmp, "clean-prefix");
  const diagnosticsDir = process.env.KONTROL_PACKAGE_DIAGNOSTICS_DIR?.trim() || undefined;
  if (diagnosticsDir) mkdirSync(diagnosticsDir, { recursive: true });
  await runPhase("install", async () => {
    const npmVersionCmd = resolveNpmCommand(["--version"]);
    let npmVersion = "unknown";
    try {
      npmVersion = execFileSync(npmVersionCmd.command, npmVersionCmd.args, {
        cwd: tmp,
        encoding: "utf8",
        timeout: 15_000,
      }).trim();
    } catch { /* best-effort diagnostic */ }
    const tarballBytes = statSync(tarball).size;
    console.log(
      `[package-release] install env: platform=${process.platform} node=${process.version} npm=${npmVersion} tarballBytes=${tarballBytes} tmpDir=${tmp}`,
    );

    const npmCacheDir = join(tmp, "npm-cache");
    const monitorLogPath = diagnosticsDir ? join(diagnosticsDir, "install-monitor.log") : undefined;
    const recordMonitor = (line) => {
      console.log(line);
      if (monitorLogPath) {
        try { appendFileSync(monitorLogPath, `${line}\n`); } catch { /* best-effort */ }
      }
    };
    const countDirEntries = (dirPath) => {
      try {
        return existsSync(dirPath) ? readdirSync(dirPath).length : 0;
      } catch {
        return -1;
      }
    };
    const summarizeCache = (dirPath) => {
      let files = 0;
      let bytes = 0;
      const walk = (current, depth) => {
        if (depth > 4 || !existsSync(current)) return;
        let entries;
        try { entries = readdirSync(current, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          const full = join(current, entry.name);
          if (entry.isDirectory()) walk(full, depth + 1);
          else if (entry.isFile()) {
            files += 1;
            try { bytes += statSync(full).size; } catch { /* best-effort */ }
          }
        }
      };
      walk(dirPath, 0);
      return { files, bytes };
    };
    const sampleProcesses = () => {
      try {
        if (process.platform === "win32") {
          return execFileSync("powershell", [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'node|npm|cmd|pwsh|powershell|python|msbuild|cl' } | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,KernelModeTime,UserModeTime,CommandLine | Format-Table -AutoSize | Out-String -Width 240",
          ], { encoding: "utf8", timeout: 10_000 }).trim();
        }
        return execFileSync("ps", ["-eo", "pid,ppid,stat,etime,rss,comm,args"], {
          encoding: "utf8",
          timeout: 5_000,
        })
          .split(/\r?\n/)
          .filter((line) => /\b(node|npm|python|make|gcc|g\+\+|gyp)\b/i.test(line))
          .slice(0, 25)
          .join("\n");
      } catch (error) {
        return `process-sample-error: ${error instanceof Error ? error.message : String(error)}`;
      }
    };

    const installStartedAt = Date.now();
    const monitorTimer = setInterval(() => {
      const elapsedS = ((Date.now() - installStartedAt) / 1000).toFixed(1);
      const topModules = countDirEntries(join(installPrefix, "node_modules"));
      const kontrolNested = countDirEntries(join(installPrefix, "node_modules", "@b-a-m-n", "kontrol", "node_modules"));
      const cacheStats = summarizeCache(npmCacheDir);
      recordMonitor(
        `[package-release] install heartbeat t=${elapsedS}s cleanPrefixNodeModules=${topModules} kontrolBundledNodeModules=${kontrolNested} npmCacheFiles=${cacheStats.files} npmCacheBytes=${cacheStats.bytes}`,
      );
      const procSnapshot = sampleProcesses();
      if (procSnapshot) {
        recordMonitor(`[package-release] install process snapshot t=${elapsedS}s:\n${formatRedactedOutputTail(procSnapshot, { maxChars: 4_000 })}`);
      }
    }, 30_000);
    if (monitorTimer.unref) monitorTimer.unref();

    const npmCmd = resolveNpmCommand([
      "install",
      "--prefix",
      installPrefix,
      "--prefer-offline",
      "--no-audit",
      "--no-fund",
      "--loglevel=verbose",
      "--foreground-scripts",
      tarball,
    ]);
    try {
      const receipt = await runQualificationProcess({
        runId: packageRunId,
        phaseId: "package-release-install",
        command: npmCmd.command,
        args: npmCmd.args,
        cwd: tmp,
        env: testHarnessEnvironment(process.env, { extraKeys: ["npm_execpath"], overrides: {
          npm_config_update_notifier: "false",
          npm_config_cache: npmCacheDir,
        } }),
        ...(diagnosticsDir ? { logDir: diagnosticsDir } : {}),
        deadlineMs: 10 * 60_000,
      });
      if (receipt.status !== "PASSED") {
        const cleanup = receipt.cleanupVerified ? "" : ` cleanupFailures=${JSON.stringify(receipt.cleanupFailures)}`;
        throw new Error(
          `npm install ${receipt.status} (exit=${receipt.exitCode ?? "n/a"}, signal=${receipt.signal ?? "none"}${cleanup}):\n` +
          formatRedactedOutputTail(receipt.outputTail),
        );
      }
    } catch (error) {
      const logsDirectory = join(npmCacheDir, "_logs");
      try {
        if (existsSync(logsDirectory)) {
          const latestLog = readdirSync(logsDirectory, { withFileTypes: true })
            .filter((entry) => entry.isFile() && entry.name.endsWith(".log"))
            .map((entry) => join(logsDirectory, entry.name))
            .sort()
            .at(-1);
          if (latestLog) {
            console.error(`[package-release] npm install log:\n${formatRedactedOutputTail(readFileSync(latestLog, "utf8"), { maxChars: 12_000 })}`);
          }
        }
      } catch (diagnosticError) {
        console.warn(
          "[package-release] Could not collect npm diagnostics:",
          diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError),
        );
      }
      throw error;
    } finally {
      clearInterval(monitorTimer);
      if (diagnosticsDir) {
        const logsDirectory = join(npmCacheDir, "_logs");
        try {
          if (existsSync(logsDirectory)) {
            const targetLogsDir = join(diagnosticsDir, "npm-logs");
            mkdirSync(targetLogsDir, { recursive: true });
            cpSync(logsDirectory, targetLogsDir, { recursive: true });
          }
        } catch { /* best-effort artifact preservation */ }
      }
    }
  });
  const installedPkg = join(installPrefix, "node_modules", "@b-a-m-n", "kontrol");
  const installedCli = join(installedPkg, "dist", "cli.js");
  const installedBin = join(installedPkg, "bin", "kontrol.mjs");
  assert.ok(existsSync(installedCli), "clean install is missing dist/cli.js");
  assert.ok(existsSync(installedBin), "clean install is missing bin/kontrol.mjs");
  const installedVersion = execFileSync(process.execPath, [installedCli, "--version"], {
    cwd: installPrefix,
    encoding: "utf8",
    timeout: 60_000,
  }).trim();
  assert.equal(installedVersion, packedPackageJson.version, "installed CLI reports the package version");
  const installedBinResolved = JSON.parse(execFileSync(process.execPath, [installedBin], {
    cwd: installPrefix,
    env: { ...process.env, KONTROL_CLI_RESOLVE_ONLY: "true" },
    encoding: "utf8",
    timeout: 60_000,
  }).trim());
  assert.equal(installedBinResolved.mode, "installed_package", "installed bin must use installed_package mode");
  assert.equal(installedBinResolved.artifactPath, realpathSync(join(installedPkg, "dist")),
    "installed bin must execute its own packaged dist/");
  const installedBinVersion = execFileSync(process.execPath, [installedBin, "--version"], {
    cwd: installPrefix,
    encoding: "utf8",
    timeout: 60_000,
  }).trim();
  assert.equal(installedBinVersion, packedPackageJson.version, "installed bin launcher reports the package version");

  // P0 (published dependency closure): the staged manifest must be pinned to
  // the exact versions in the candidate's qualification fingerprint, and the
  // clean install must resolve exactly that closure — @b-a-m-n/kontrol@X
  // identifies one runtime, not whatever a caret range resolves to later.
  const candidateMeta = JSON.parse(readFileSync(join(pkg, "dist", "build-meta.json"), "utf8"));
  assert.ok(candidateMeta.dependencies && typeof candidateMeta.dependencies === "object",
    "candidate build identity carries a dependency fingerprint");
  assert.equal(existsSync(join(pkg, "npm-shrinkwrap.json")), false,
    "release must not rely on npm-shrinkwrap in a dependency tarball");
  const packageDependencies = [
    ...Object.keys(packedPackageJson.dependencies ?? {}),
    ...Object.keys(packedPackageJson.optionalDependencies ?? {}),
  ].sort();
  assert.deepEqual([...packedPackageJson.bundleDependencies].sort(), packageDependencies,
    "the packed dependency tree must bundle every declared runtime dependency");
  for (const [name, exact] of Object.entries(candidateMeta.dependencies)) {
    const declaredExact = packedPackageJson.dependencies?.[name] ?? packedPackageJson.optionalDependencies?.[name];
    assert.equal(
      declaredExact,
      exact,
      `staged manifest must pin ${name} to the qualified exact version ${exact}`,
    );
    assert.doesNotMatch(String(declaredExact), /^[\^~]/, `no range specifiers in the published closure (${name})`);
  }
  {
    const lock = JSON.parse(readFileSync(join(installPrefix, "node_modules", "@b-a-m-n", "kontrol", "package.json"), "utf8"));
    for (const [name, exact] of Object.entries(candidateMeta.dependencies)) {
      const installedVersionForDep = (() => {
        try {
          return JSON.parse(readFileSync(join(installedPkg, "node_modules", name, "package.json"), "utf8")).version;
        } catch {
          return undefined; // optional/native dep not installed in this env
        }
      })();
      if (installedVersionForDep !== undefined) {
        assert.equal(installedVersionForDep, exact, `installed ${name} must be the qualified version (${exact}, got ${installedVersionForDep})`);
      }
    }
    void lock;
  }
  const sourceLock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  for (const [location, expected] of Object.entries(sourceLock.packages ?? {})) {
    if (!location.startsWith("node_modules/") || typeof expected?.version !== "string" || expected.dev) continue;
    const installedManifest = join(installedPkg, location, "package.json");
    if (!existsSync(installedManifest)) continue; // platform-specific or optional package omitted by npm
    assert.equal(
      JSON.parse(readFileSync(installedManifest, "utf8")).version,
      expected.version,
      `installed ${location} must match the shipped shrinkwrap version`,
    );
  }

  const servicePreview = JSON.parse(execFileSync(process.execPath, [installedCli, "service", "unit", "--json"], {
    cwd: installPrefix,
    env: {
      ...serviceEnvForInstall(tmp, installPrefix),
      KONTROL_STATE_DIR: join(tmp, "service-preview-state"),
    },
    encoding: "utf8",
    timeout: 60_000,
  }));
  assert.equal(servicePreview.build.buildId, JSON.parse(readFileSync(join(installedPkg, "dist/build-meta.json"), "utf8")).buildId);
  const expectedCanonicalCli = realpathSync(installedCli);
  const expectedExecStart = `ExecStart=/usr/bin/env node ${systemdQuoteForTest(expectedCanonicalCli)} serve`;
  assert.match(
    servicePreview.unit,
    /^ExecStart=\/usr\/bin\/env node ".*dist(?:\/|\\\\)cli\.js" serve$/m,
    "installed service must launch the packaged CLI",
  );
  assert.ok(
    servicePreview.unit.split(/\r?\n/).includes(expectedExecStart),
    `installed service ExecStart must match exact systemd-quoted canonical CLI (${expectedExecStart})`,
  );
  assert.doesNotMatch(servicePreview.unit, /tsx|src\/config|kontrol-user-service\.sh/);

  const servicePort = await unusedTcpPort();
  const serviceState = join(tmp, "installed-state");
  // Fixture ownership for the tunnel health probe: the doctor must not read
  // the ambient production tunnel on 127.0.0.1:8080. Point it at an
  // unbound port so both tunnel checks report UNAVAILABLE instead of
  // mistaking unrelated live state for the fixture's result.
  const tunnelHealthPort = await unusedTcpPort();
  const serviceEnv = testHarnessEnvironment(process.env, { overrides: {
    HOST: "127.0.0.1",
    PORT: String(servicePort),
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_TUNNEL_HEALTH_URL: `http://127.0.0.1:${tunnelHealthPort}`,
    KONTROL_ALLOWED_ROOTS: installPrefix,
    KONTROL_ALLOWED_HOSTS: "127.0.0.1,localhost",
    KONTROL_PUBLIC_BASE_URL: `http://127.0.0.1:${servicePort}`,
    KONTROL_STATE_DIR: serviceState,
    KONTROL_WORKTREE_ROOT: join(tmp, "installed-worktrees"),
    KONTROL_ACP_ENABLED: "false",
    KONTROL_LOG_FORMAT: "pretty",
    // Exercise the real zero-configuration secure baseline: structured
    // read-only discovery is frictionless, while arbitrary shell and file
    // mutation return approval_required without executing.
    KONTROL_TUNNEL_REVIEWER_SECRET: "package-release-reviewer-secret-long-enough",
  } });
  // Fixture ownership: the doctor probe must not read the ambient
  // ~/.kontrol/config.json. That file belongs to the operator, not the
  // fixture; an unrelated legacy config would fail this gate on an
  // otherwise healthy artifact. The legacy-config FAIL branch itself stays
  // covered by config.test.ts against fixture homes.
  const doctorHome = join(tmp, "doctor-home");
  mkdirSync(doctorHome, { recursive: true });
  const doctorOutput = await runPhase("doctor", () => execFileSync(process.execPath, [installedCli, "doctor"], {
    cwd: installPrefix,
    env: { ...serviceEnv, HOME: doctorHome },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"], // capture stderr — review #10
    timeout: 90_000,
  }));
  assert.match(doctorOutput, /Mutation policy/, "installed doctor reports the trust posture");

  const serverHarness = startInstalledServer({
    cliPath: installedCli,
    cwd: installPrefix,
    env: serviceEnv,
    label: "package-release-server",
  });
  try {
    const ready = await runPhase("server-ready", () => serverHarness.waitForReady(`http://127.0.0.1:${servicePort}/healthz`, { timeoutMs: 30_000 }));
    console.log(`[package-release] server ready in ${ready.startupMs}ms`);
    if (ready.startupMs > 10_000) {
      console.warn(`[package-release] WARNING: server startup took ${ready.startupMs}ms (objective: <10s)`);
    }
    assert.equal(serverHarness.child.exitCode, null, "installed server remains alive after binding");

    const mcpUrl = `http://127.0.0.1:${servicePort}/mcp`;
    const initialized = await postMcp(mcpUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "package-release", version: "1" } },
    });
    assert.equal(initialized.response.status, 200, "installed MCP endpoint initializes");
    const sessionId = initialized.response.headers.get("mcp-session-id");
    assert.ok(sessionId, "MCP initialize returns a session identity");
    await postMcp(mcpUrl, { jsonrpc: "2.0", method: "notifications/initialized", params: {} }, sessionId);

    const listed = await postMcp(mcpUrl, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    }, sessionId);
    const toolNames = (listed.body?.result?.tools ?? []).map((tool) => tool.name);
    for (const name of ["read", "grep", "glob", "ls"]) {
      assert.ok(toolNames.includes(name), `installed default tool surface includes structured ${name}; got ${JSON.stringify(toolNames)}`);
    }

    const opened = await postMcp(mcpUrl, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "open_workspace", arguments: { path: installPrefix } },
    }, sessionId);
    assert.equal(opened.response.status, 200, "installed open_workspace call succeeds");
    const workspaceId = opened.body?.result?.structuredContent?.workspaceId;
    assert.equal(typeof workspaceId, "string", "open_workspace returns a workspace ID");

    const read = await postMcp(mcpUrl, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "read", arguments: { workspaceId, path: "package.json", limit: 5 } },
    }, sessionId);
    assert.equal(read.response.status, 200, "installed read call succeeds");
    assert.match(JSON.stringify(read.body), /@b-a-m-n\/kontrol/, "installed read returns package contents");

    const grep = await postMcp(mcpUrl, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "grep", arguments: { workspaceId, pattern: "@b-a-m-n", path: "package.json" } },
    }, sessionId);
    assert.equal(grep.response.status, 200, "installed grep call succeeds without approval");
    assert.match(JSON.stringify(grep.body), /@b-a-m-n\/kontrol/, "installed grep returns repository matches");

    const glob = await postMcp(mcpUrl, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "glob", arguments: { workspaceId, pattern: "**/*.json" } },
    }, sessionId);
    assert.equal(glob.response.status, 200, "installed glob call succeeds without approval");
    assert.doesNotMatch(JSON.stringify(glob.body), /approval_required/, "installed glob does not enter the approval boundary");

    const ls = await postMcp(mcpUrl, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "ls", arguments: { workspaceId, path: "." } },
    }, sessionId);
    assert.equal(ls.response.status, 200, "installed ls call succeeds without approval");
    assert.match(JSON.stringify(ls.body), /package\.json/, "installed ls returns directory entries");

    const bash = await postMcp(mcpUrl, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "bash", arguments: { workspaceId, command: "pwd" } },
    }, sessionId);
    assert.equal(bash.response.status, 200, "installed bash returns the approval boundary");
    assert.equal(bash.body?.result?.structuredContent?.status, "approval_required", "installed bash is gated by the secure baseline");

    const write = await postMcp(mcpUrl, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "write", arguments: { workspaceId, path: "should-not-be-written.txt", content: "blocked" } },
    }, sessionId);
    assert.equal(write.response.status, 200, "installed write returns the approval boundary");
    assert.equal(write.body?.result?.structuredContent?.status, "approval_required", "installed write is gated by the secure baseline");
    assert.equal(existsSync(join(installPrefix, "should-not-be-written.txt")), false, "gated write does not execute");

    const edit = await postMcp(mcpUrl, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "edit", arguments: { workspaceId, path: "package.json", edits: [{ oldText: "never-match", newText: "blocked" }] } },
    }, sessionId);
    assert.equal(edit.response.status, 200, "installed edit returns the approval boundary");
    assert.equal(edit.body?.result?.structuredContent?.status, "approval_required", "installed edit is gated by the secure baseline");
  } finally {
    await serverHarness.stop({ timeoutMs: 15_000 });
  }

  await runPhase("codex-boundary", () => exerciseInstalledCodexMutationBoundary(installedCli, installPrefix, serviceEnv, tmp));
  await runPhase("service-lifecycle", () => exerciseInstalledServiceLifecycle(installedPkg, tmp));

  // Review #9: shipped-adapter validation must run against the CLEAN
  // installation only. The checkout's node_modules used to be symlinked in
  // here, which could satisfy an adapter's imports with dependencies the
  // package never declared — defeating the isolation this test exists for.
  const rootNodeModules = join(root, "node_modules");
  assert.equal(
    existsSync(join(pkg, "node_modules")) && realpathSync(join(pkg, "node_modules")) === realpathSync(rootNodeModules),
    false,
    "installed package must not resolve modules through the checkout's node_modules",
  );

  // Packed-manifest hygiene: no secrets, state, or scratch artifacts ship.
  // (.env.example is an intentional, secret-free template and is allowed.)
  // build-meta.json / runtime-identity.js are required shipped code modules
  // (immutable identity + reconciliation helpers), not user-specific state.
  const forbiddenPatterns = [
    [/^\.env$/, "environment file with potential secrets"],
    [/^\.env\.(?!example$)/, "environment file variant"],
    [/(^|\/)\.kontrol(\/|$)/, "runtime state directory"],
    [/(^|\/)__pycache__(\/|$)/, "python bytecode cache"],
    [/\.sqlite(-wal|-shm)?$/, "database state"],
    [/server\.identity\.json/, "runtime identity state"],
    [/(^|\/)(dist\.previous|\.kontrol-build-)/, "build scratch"],
    [/\/(home|Users)\//, "user-specific absolute path"],
    [/\.(log|pid)$/, "runtime artifact"],
  ];
  for (const file of listFiles(pkg)) {
    for (const [pattern, reason] of forbiddenPatterns) {
      if (pattern.test(file)) {
        assert.fail(`packed manifest contains ${reason}: ${file}`);
      }
    }
  }

  console.log("[package-release] validating installed server and shipped adapters...");
  const shippedScripts = [
    "scripts/acp-crush-adapter.mjs",
    "scripts/acp-hermes-native-adapter.mjs",
    "scripts/acp-stdio-duplex-adapter.mjs",
    "scripts/mcp-stdio-bridge.mjs",
  ];

  for (const script of shippedScripts) {
    // Validate the script from the CLEAN INSTALL, not the extracted tarball —
    // the installed copy is the artifact users actually run.
    const scriptPath = join(installedPkg, script);
    assert.ok(existsSync(scriptPath), `clean install is missing ${script}`);
    const source = await readFile(scriptPath, "utf8");
    assert.equal(
      source.includes("../src/"),
      false,
      `${script} imports from ../src, which is not shipped`,
    );
    execFileSync(process.execPath, [scriptPath, "--validate-imports"], {
      cwd: join(installPrefix, "node_modules", "@b-a-m-n", "kontrol"),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
  }

  for (const script of ["scripts/probe-ingress-bridge.mjs", "scripts/qualify-caddy-bridge.mjs", "scripts/lib/mcp-endpoint-selector.mjs", "scripts/mcp-owner-stdio-bridge.mjs"]) {
    assert.ok(existsSync(join(installedPkg, script)), `clean install is missing ${script}`);
  }
  for (const module of ["dist/ingress/health-store.js", "dist/ingress/proxy-context.js"]) {
    assert.ok(existsSync(join(installedPkg, module)), `clean install is missing qualification dependency ${module}`);
  }

  console.log("package-release.test.mjs: shipped adapter imports validated");
} catch (error) {
  primaryError = error;
  throw error;
} finally {
  const cleanupStartedAt = Date.now();
  console.log("[package-release] cleanup START");
  cleanupPreservingPrimaryError(tmp, primaryError, {
    label: "package-release",
    tolerateWindowsTransient: true,
  });
  console.log(`[package-release] cleanup PASS ${((Date.now() - cleanupStartedAt) / 1000).toFixed(1)}s`);
}

async function exerciseInstalledCodexMutationBoundary(installedCli, installPrefix, baseEnv, tmpRoot) {
  const port = await unusedTcpPort();
  const stateDir = join(tmpRoot, "installed-codex-state");
  const env = {
    ...baseEnv,
    PORT: String(port),
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TOOL_MODE: "codex",
  };
  const codexHarness = startInstalledServer({
    cliPath: installedCli,
    cwd: installPrefix,
    env,
    label: "package-release-codex",
  });
  try {
    const ready = await codexHarness.waitForReady(`http://127.0.0.1:${port}/healthz`, { timeoutMs: 30_000 });
    console.log(`[package-release] codex server ready in ${ready.startupMs}ms`);
    const url = `http://127.0.0.1:${port}/mcp`;
    let id = 1;
    const initialized = await postMcp(url, {
      jsonrpc: "2.0",
      id: id++,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "package-codex-boundary", version: "1" } },
    });
    const sessionId = initialized.response.headers.get("mcp-session-id");
    assert.ok(sessionId, "codex-mode installed MCP initialize returns a session identity");
    await postMcp(url, { jsonrpc: "2.0", method: "notifications/initialized", params: {} }, sessionId);
    const listed = await postMcp(url, { jsonrpc: "2.0", id: id++, method: "tools/list", params: {} }, sessionId);
    assert.ok((listed.body?.result?.tools ?? []).some((tool) => tool.name === "apply_patch"), "codex-mode installed surface includes apply_patch");
    const opened = await postMcp(url, {
      jsonrpc: "2.0",
      id: id++,
      method: "tools/call",
      params: { name: "open_workspace", arguments: { path: installPrefix } },
    }, sessionId);
    const workspaceId = opened.body?.result?.structuredContent?.workspaceId;
    assert.equal(typeof workspaceId, "string", "codex-mode open_workspace returns a workspace ID");
    const patch = await postMcp(url, {
      jsonrpc: "2.0",
      id: id++,
      method: "tools/call",
      params: {
        name: "apply_patch",
        arguments: {
          workspaceId,
          patch: "*** Begin Patch\n*** Add File: should-not-be-patched.txt\n+blocked\n*** End Patch",
        },
      },
    }, sessionId);
    assert.equal(patch.response.status, 200, "codex-mode apply_patch returns the approval boundary");
    assert.equal(patch.body?.result?.structuredContent?.status, "approval_required", `codex-mode apply_patch is gated by the secure baseline: ${JSON.stringify(patch.body)}`);
    assert.equal(existsSync(join(installPrefix, "should-not-be-patched.txt")), false, "gated apply_patch does not execute");
  } finally {
    await codexHarness.stop({ timeoutMs: 15_000 });
  }
}

async function exerciseInstalledServiceLifecycle(installedPkg, tmpRoot) {
  const serviceModule = await import(pathToFileURL(join(installedPkg, "dist", "service.js")).href);
  const databaseModule = await import(pathToFileURL(join(installedPkg, "dist", "db", "client.js")).href);
  const backupModule = await import(pathToFileURL(join(installedPkg, "dist", "db", "deployment-backup.js")).href);
  const migrationsModule = await import(pathToFileURL(join(installedPkg, "dist", "db", "migrations.js")).href);
  const installedRequire = createRequire(pathToFileURL(join(installedPkg, "package.json")));
  const Database = installedRequire("better-sqlite3");
  const rootDir = join(tmpRoot, "installed-service-lifecycle");
  const candidate = join(rootDir, "candidate");
  mkdirSync(candidate, { recursive: true });
  const baseMeta = JSON.parse(readFileSync(join(installedPkg, "dist", "build-meta.json"), "utf8"));
  // Seal the real content identity with the canonical v5 tree hash:
  // installation recomputes the tree hash and refuses mismatched
  // metadata before any readiness path runs.
  const { treeContentSha256 } = await import(pathToFileURL(join(installedPkg, "dist", "release-integrity.js")).href);
  const candidateCli = "#!/usr/bin/env node\n";
  writeFileSync(join(candidate, "cli.js"), candidateCli);
  const candidateContentSha = treeContentSha256(candidate);
  const candidateMeta = {
    ...baseMeta,
    releaseFormatVersion: 5,
    buildId: `${baseMeta.buildId}-candidate`,
    contentSha256: candidateContentSha,
    schemaVersion: Number(baseMeta.schemaVersion) + 1,
    maxReadableSchemaVersion: Number(baseMeta.maxReadableSchemaVersion) + 1,
  };
  writeFileSync(join(candidate, "build-meta.json"), JSON.stringify(candidateMeta));

  // Hermetic operator configuration: without an explicit fixture config dir
  // this exercise would inherit the ambient ~/.kontrol/config.json, and any
  // operator-configured tunnel would become a required rollback auxiliary
  // that the stubbed systemctl can never activate.
  const fixtureConfigDir = join(rootDir, "kontrol-config");
  mkdirSync(fixtureConfigDir, { recursive: true });
  writeFileSync(join(fixtureConfigDir, "config.json"), JSON.stringify({ serviceComponents: [] }));
  // Explicit environment file: with no tunnel configured, install no longer
  // materializes one as a side effect, so the fixture provides its own.
  const fixtureEnvDir = join(tmpRoot, "service-config-home", "kontrol");
  mkdirSync(fixtureEnvDir, { recursive: true });
  writeFileSync(join(fixtureEnvDir, "environment"), "PORT=9\n", { mode: 0o600 });
  const env = {
    ...serviceEnvForInstall(tmpRoot, rootDir),
    KONTROL_CONFIG_DIR: fixtureConfigDir,
    KONTROL_STATE_DIR: join(rootDir, "database state"),
    KONTROL_USER_SERVICE_NAME: "kontrol-package-fixture.service",
  };
  const paths = serviceModule.servicePaths(env);
  const calls = [];
  let migrationApplications = 0;
  let migrationVerified = false;
  const dependencies = {
    currentArtifactPath: () => join(installedPkg, "dist"),
    requireSystemd: () => undefined,
    // Fixture ownership for stop verification: the stubbed systemctl never
    // starts real units, so nothing is ever active. Without this stub the
    // check shells to the ambient systemd manager, where an unrelated live
    // stack (notably the fixed-name kontrol.target) would fail the fixture.
    probeUnitActive: () => false,
    systemctl: (_servicePaths, args) => {
      calls.push(args.join(" "));
    },
    onUpgradeCheckpoint: (checkpoint, { deploymentId }) => {
      if (checkpoint !== "after_activate_before_ready") return;
      assert.equal(migrationApplications, 0, "candidate migration must execute exactly once");
      const dbPath = databaseModule.databasePath(paths.stateDir);
      const sqlite = new Database(dbPath);
      try {
        backupModule.captureMigrationBackup(sqlite, dbPath, paths.stateDir, deploymentId, candidateMeta.schemaVersion);
        sqlite.exec("create table installed_candidate_only (id text primary key not null)");
        sqlite.prepare("insert into kontrol_schema_migrations (version, name, applied_at) values (?, ?, ?)").run(
          candidateMeta.schemaVersion,
          "installed_package_fixture_migration",
          new Date().toISOString(),
        );
        const migratedSchema = sqlite.prepare("select max(version) as version from kontrol_schema_migrations").get();
        assert.equal(migratedSchema.version, candidateMeta.schemaVersion, "candidate migration must advance schema version before readiness");
        sqlite.prepare("select * from installed_candidate_only").all();
        migrationApplications += 1;
        migrationVerified = true;
      } finally {
        sqlite.close();
      }
    },
    waitForReady: async (_servicePaths, expected) => {
      if (expected.buildId === candidateMeta.buildId) {
        assert.equal(migrationVerified, true, "candidate database mutation must precede readiness failure");
        throw new Error("installed candidate failed readiness");
      }
    },
  };

  await serviceModule.runServiceCommand(["install"], env, dependencies);
  const initial = databaseModule.openDatabase(paths.stateDir);
  initial.close();
  await assert.rejects(
    () => serviceModule.runServiceCommand(["upgrade"], env, { ...dependencies, currentArtifactPath: () => candidate }),
    /Candidate .* failed readiness; previous build .* and database were restored/,
  );
  assert.equal(migrationApplications, 1, "rollback fixture must apply exactly one candidate migration");
  assert.equal(migrationVerified, true, "candidate database mutation must have been verified before rollback");
  const restoredState = JSON.parse(readFileSync(paths.statePath, "utf8"));
  assert.equal(restoredState.buildId, baseMeta.buildId, "installed service rollback restores the previous artifact");
  const sqlite = new Database(databaseModule.databasePath(paths.stateDir), { readonly: true });
  try {
    const schema = sqlite.prepare("select max(version) as version from kontrol_schema_migrations").get();
    assert.equal(schema.version, migrationsModule.LATEST_SCHEMA_VERSION, "installed service rollback restores the prior schema");
    assert.throws(() => sqlite.prepare("select * from installed_candidate_only").get(), /no such table/);
  } finally {
    sqlite.close();
  }
  // Full-stack lifecycle contract: the candidate stops the aggregate target
  // (never just the core unit), and rollback stops, reloads, and restarts
  // through the target as well. The core-only stop/start sequence this
  // asserted before is the behavior review finding #1 ordered removed.
  assert.deepEqual(calls.slice(-5), [
    "stop kontrol.target",
    "enable --now kontrol.target",
    "stop kontrol.target",
    "daemon-reload",
    "enable --now kontrol.target",
  ]);
}

function assertUserFacingBranding(pkg) {
  const checkedFiles = listFiles(pkg).filter((file) =>
    [
      ".env.example",
      "README.md",
      "package.json",
      "NOTICE",
      "docs",
    ].some((prefix) => file === prefix || file.startsWith(`${prefix}/`)),
  );

  for (const file of checkedFiles) {
    if (/\.(png|jpg|jpeg|gif|webp|ico)$/i.test(file)) continue;
    const text = readFileSync(join(pkg, file), "utf8");
    const withoutAttribution = removeAllowedAttribution(file, text);

    assert.equal(
      /Dev Desktop|devdesktop|dev desktop/.test(withoutAttribution),
      false,
      `${file} contains old Dev Desktop branding`,
    );
    assert.equal(
      /(^|[^A-Za-z])devspace([^A-Za-z]|$)/i.test(withoutAttribution),
      false,
      `${file} contains old DevSpace branding outside attribution`,
    );
    assert.equal(
      /OpenCollective|GitHub Sponsors|sponsor|funding|donate|buy me a coffee/i.test(text),
      false,
      `${file} contains funding/sponsor copy`,
    );
    assert.equal(
      /github\.com\/bamn\/kontrol/i.test(text),
      false,
      `${file} uses lowercase bamn GitHub owner; use B-A-M-N`,
    );
  }
}

function serviceEnvForInstall(tmpRoot, installPrefix) {
  return testHarnessEnvironment(process.env, { overrides: {
    XDG_CONFIG_HOME: join(tmpRoot, "service-config-home"),
    XDG_DATA_HOME: join(tmpRoot, "service-data-home"),
    KONTROL_SERVICE_DATA_DIR: join(tmpRoot, "service-data"),
    KONTROL_ALLOWED_ROOTS: installPrefix,
    // Fixture reviewer credential: `service unit` generation is guarded by
    // the tunnel reviewer-auth check under an ask-capable policy, so the
    // fixture must present the dedicated secret (never a real credential).
    KONTROL_TUNNEL_REVIEWER_SECRET: "package-release-fixture-reviewer-secret",
  } });
}

function removeAllowedAttribution(file, text) {
  if (file === "NOTICE") return "";
  if (file !== "README.md") return text;
  return text.replace(/## Attribution[\s\S]*?(?=\n## |\n# |\s*$)/, "");
}

function listFiles(base, dir = "") {
  const out = [];
  for (const entry of readdirSync(join(base, dir))) {
    const rel = dir ? `${dir}/${entry}` : entry;
    const path = join(base, rel);
    const stat = statSync(path);
    if (stat.isDirectory()) out.push(...listFiles(base, rel));
    else if (stat.isFile()) out.push(rel);
  }
  return out;
}

function extractTgz(tarball, destination) {
  const buffer = gunzipSync(readFileSyncBuffer(tarball));
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    offset += 512;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    if (!name) break;
    const sizeOctal = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const size = sizeOctal ? Number.parseInt(sizeOctal, 8) : 0;
    const type = header[156];
    const outputPath = join(destination, name);
    if (type === 53) {
      mkdirSync(outputPath, { recursive: true });
    } else if (type === 48 || type === 0) {
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, buffer.subarray(offset, offset + size));
    }
    offset += Math.ceil(size / 512) * 512;
  }
}

function readFileSyncBuffer(path) {
  return readFileSync(path);
}

async function unusedTcpPort() {
  const probe = createNetServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve) => probe.close(resolve));
  assert.ok(port > 0, "failed to allocate a test port");
  return port;
}

async function postMcp(url, body, sessionId) {
  return postMcpBounded(url, body, { sessionId, timeoutMs: 30_000 });
}
