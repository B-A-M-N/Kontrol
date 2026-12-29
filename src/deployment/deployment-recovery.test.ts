/**
 * Regression suite for P0 Kontrol deployment lifecycle contracts:
 * - External transient user-systemd deployment worker (`systemd-run --user`)
 * - Synchronous cgroup fence rejecting execution inside Kontrol service cgroups
 * - Durable, integrity-checked rollback capsule persisted before any mutation
 *   (mode 0600 environment backup; zero secrets in manifest or journal JSON)
 * - Crash-injection recovery at all 4 checkpoints:
 *   1. immediately after `prepared`
 *   2. immediately after `stop` (both forward commit and activation-failure capsule rollback)
 *   3. after candidate activation (`activate`) before readiness
 *   4. after readiness before journal commit (idempotent commit without restart)
 * - Legacy interrupted transaction recovery (without rollback capsule):
 *   both forward commit and verified legacy rollback reporting the limitation explicitly.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { treeContentSha256 } from "../release-integrity.js";
import { kontrolConfigDir } from "../user-config.js";
import {
  DeploymentCrashInjectionError,
  detectKontrolServiceCgroup,
  inspectDeploymentTransaction,
  loadRollbackCapsule,
  recoverDeployment,
  rollbackCapsuleDir,
  rollbackCapsuleManifestPath,
  runServiceCommand,
  servicePaths,
  type ExternalDeploymentWorkerLaunch,
  type ServiceCommandDependencies,
  type UpgradeCrashCheckpoint,
} from "../service.js";

function createFakeRelease(root: string, buildId: string, schemaVersion = 140): string {
  const dir = join(root, `artifact-${buildId}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cli.js"), `#!/usr/bin/env node\n// build ${buildId}\n`, { mode: 0o755 });
  writeFileSync(join(dir, "server.js"), `export const buildId = ${JSON.stringify(buildId)};\n`);
  const contentSha256 = treeContentSha256(dir);
  writeFileSync(
    join(dir, "build-meta.json"),
    `${JSON.stringify({
      buildId,
      contentSha256,
      releaseFormatVersion: 5,
      schemaVersion,
      minReadableSchemaVersion: 1,
      maxReadableSchemaVersion: schemaVersion,
    }, null, 2)}\n`,
  );
  return dir;
}

function makeTestEnv(root: string, label: string): { env: NodeJS.ProcessEnv; envFile: string; stateDir: string } {
  const base = join(root, label);
  const configHome = join(base, "config");
  const kontrolConfig = join(base, "kontrol-config");
  const dataHome = join(base, "data");
  const stateDir = join(base, "state");
  const envFile = join(configHome, "kontrol", "environment");
  mkdirSync(join(configHome, "kontrol"), { recursive: true, mode: 0o700 });
  mkdirSync(kontrolConfig, { recursive: true, mode: 0o700 });
  mkdirSync(dataHome, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(kontrolConfig, "config.json"),
    `${JSON.stringify({ serviceComponents: [] }, null, 2)}\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    envFile,
    "PORT=7676\nKONTROL_ACP_REVIEWER_SECRET=super-secret-reviewer-value-1234567890\n",
    { mode: 0o600 },
  );
  chmodSync(envFile, 0o600);
  const env: NodeJS.ProcessEnv = {
    HOME: base,
    PATH: process.env.PATH,
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: dataHome,
    KONTROL_CONFIG_DIR: kontrolConfig,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_SERVICE_DATA_DIR: join(dataHome, "kontrol"),
    KONTROL_USER_SERVICE_NAME: "kontrol-core.service",
    KONTROL_USER_ENV_FILE: envFile,
    // Put secrets in process env too, to prove systemd-run never leaks them onto argv/--setenv.
    KONTROL_ACP_REVIEWER_SECRET: "super-secret-reviewer-value-1234567890",
    KONTROL_WEBUI_REVIEWER_SECRET: "super-secret-webui-value-1234567890",
  };
  return { env, envFile, stateDir };
}

function createFakeSystemdHarness(initialActive = true) {
  const commands: string[][] = [];
  let targetActive = initialActive;
  const enabledUnits = new Map<string, boolean>();
  const deps: ServiceCommandDependencies = {
    requireSystemd: () => undefined,
    readSelfCgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/kontrol-deployment-test.service\n",
    systemctl: (_paths, args) => {
      commands.push([...args]);
      if (args[0] === "stop" && args[1] === "kontrol.target") {
        targetActive = false;
      } else if (args[0] === "enable" && args[1] === "--now" && args[2] === "kontrol.target") {
        targetActive = true;
      } else if (args[0] === "enable") {
        for (const u of args.slice(1)) {
          if (!u.startsWith("-")) enabledUnits.set(u, true);
        }
      } else if (args[0] === "disable") {
        for (const u of args.slice(1)) {
          if (!u.startsWith("-")) enabledUnits.set(u, false);
        }
      }
    },
    probeUnitActive: () => targetActive,
    probeUnitEnabled: (unit) => enabledUnits.get(unit) ?? true,
    waitForReady: async () => undefined,
  };
  return { commands, deps, isActive: () => targetActive, setActive: (v: boolean) => { targetActive = v; }, enabledUnits };
}

const root = mkdtempSync(join(tmpdir(), "kontrol-deploy-recovery-test-"));

try {
  const artifactPrev = createFakeRelease(root, "3a774a21f59d9177", 140);
  const artifactCand = createFakeRelease(root, "07ec3d9f4894e2ec", 140);

  // ── 0. Environment isolation: kontrolConfigDir & servicePaths respect env.HOME ──
  {
    const fakeHome = join(root, "isolated-home-check");
    mkdirSync(fakeHome, { recursive: true });
    assert.equal(
      kontrolConfigDir({ HOME: fakeHome }),
      join(fakeHome, ".kontrol"),
      "kontrolConfigDir(env) must honor env.HOME instead of ambient process homedir()",
    );
    const derivedPaths = servicePaths({ HOME: fakeHome });
    assert.equal(derivedPaths.dataRoot, join(fakeHome, ".local", "share", "kontrol"));
    assert.equal(derivedPaths.stateDir, join(fakeHome, ".local", "share", "kontrol"));
    assert.equal(derivedPaths.unitPath, join(fakeHome, ".config", "systemd", "user", "kontrol-core.service"));
    assert.equal(derivedPaths.environmentFile, join(fakeHome, ".config", "kontrol", "environment"));
  }

  // ── 1. External transient worker via systemd-run --user + no secrets on argv ──
  {
    const { env } = makeTestEnv(root, "external-worker");
    const launches: ExternalDeploymentWorkerLaunch[] = [];
    const harness = createFakeSystemdHarness(true);
    await runServiceCommand(["install"], env, {
      ...harness.deps,
      currentArtifactPath: () => artifactPrev,
    });
    await runServiceCommand(["upgrade", "--detach", "--transaction-id", "systemd-upgrade-test-external-1"], env, {
      ...harness.deps,
      // Even when invoked from inside kontrol-core.service cgroup, --detach succeeds because it externalizes!
      readSelfCgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/kontrol-core.service\n",
      currentArtifactPath: () => artifactCand,
      launchDeploymentWorker: (launch) => { launches.push(launch); },
    });
    assert.equal(launches.length, 1);
    const launch = launches[0]!;
    assert.ok(launch.unitName.startsWith("kontrol-deployment-"), `expected transient deployment unit name, got ${launch.unitName}`);
    assert.notEqual(launch.unitName, "kontrol-core.service");
    assert.ok(launch.args.includes("--user"));
    assert.ok(launch.args.includes("--collect"));
    assert.ok(launch.args.includes("--deployment-worker"));
    assert.ok(launch.args.includes("systemd-upgrade-test-external-1"));
    assert.ok(launch.args.some((a) => a.startsWith("--property=EnvironmentFile=")));
    assert.equal(launch.args.some((a) => a.includes("PartOf=kontrol.target")), false, "deployment worker must NEVER be PartOf=kontrol.target");
    const serializedArgs = JSON.stringify(launch.args);
    assert.equal(serializedArgs.includes("super-secret-reviewer-value"), false, "secrets must NEVER appear on systemd-run argv");
    assert.equal(serializedArgs.includes("super-secret-webui-value"), false, "secrets must NEVER appear on systemd-run argv");
  }

  // ── 1b. Stale CLI promotion is refused before ANY service configuration mutation ──
  {
    const { env } = makeTestEnv(root, "stale-cli-promotion");
    const harness = createFakeSystemdHarness(true);
    await runServiceCommand(["install"], env, {
      ...harness.deps,
      currentArtifactPath: () => artifactPrev,
    });
    const paths = servicePaths(env);
    const installedBefore = readFileSync(join(paths.dataRoot, "service.json"), "utf8");
    const unitBefore = readFileSync(paths.unitPath, "utf8");
    await assert.rejects(
      () => runServiceCommand(["upgrade"], env, {
        ...harness.deps,
        currentArtifactPath: () => artifactCand,
        executingCliPath: () => join(artifactPrev, "cli.js"),
      }),
      /Refusing stale CLI promotion/,
    );
    assert.equal(readFileSync(join(paths.dataRoot, "service.json"), "utf8"), installedBefore, "stale CLI must not move the installed pointer");
    assert.equal(readFileSync(servicePaths(env).unitPath, "utf8"), unitBefore, "stale CLI must not rewrite the installed unit");
    console.log("PASS: stale executing CLI rejected before promotion mutation");
  }

  // ── 2. Synchronous cgroup fence rejects running inside kontrol-core.service ──
  {
    const { env } = makeTestEnv(root, "cgroup-fence");
    const paths = servicePaths(env);
    const harness = createFakeSystemdHarness(true);
    await runServiceCommand(["install"], env, { ...harness.deps, currentArtifactPath: () => artifactPrev });

    assert.equal(
      detectKontrolServiceCgroup(paths, {
        readSelfCgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/kontrol-core.service\n",
      }),
      "kontrol-core.service",
    );
    assert.equal(
      detectKontrolServiceCgroup(paths, {
        readSelfCgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/kontrol-deployment-123.service\n",
      }),
      undefined,
      "transient kontrol-deployment-* worker must NOT be blocked by cgroup fence",
    );

    await assert.rejects(
      () => runServiceCommand(["upgrade"], env, {
        ...harness.deps,
        readSelfCgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/kontrol-core.service\n",
        currentArtifactPath: () => artifactCand,
      }),
      /Refusing synchronous `kontrol service upgrade` inside Kontrol systemd service cgroup/,
    );
    await assert.rejects(
      () => runServiceCommand(["recover-deployment", "systemd-upgrade-fake-1"], env, {
        ...harness.deps,
        readSelfCgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/kontrol-core.service\n",
      }),
      /Refusing synchronous `kontrol service recover-deployment` inside Kontrol systemd service cgroup/,
    );
  }

  // ── 3. Crash-injection at ALL FOUR checkpoints + rollback capsule integrity ──
  const checkpoints: Array<{ checkpoint: UpgradeCrashCheckpoint; expectedStage: string; expectAlreadyReadyNoRestart?: boolean }> = [
    { checkpoint: "after_prepared", expectedStage: "prepared" },
    { checkpoint: "after_stop", expectedStage: "stop" },
    { checkpoint: "after_activate_before_ready", expectedStage: "activate" },
    { checkpoint: "after_ready_before_commit", expectedStage: "activate", expectAlreadyReadyNoRestart: true },
  ];

  for (const { checkpoint, expectedStage, expectAlreadyReadyNoRestart } of checkpoints) {
    const { env, stateDir } = makeTestEnv(root, `crash-${checkpoint}`);
    const paths = servicePaths(env);
    const harness = createFakeSystemdHarness(true);
    await runServiceCommand(["install"], env, { ...harness.deps, currentArtifactPath: () => artifactPrev });

    const txId = `systemd-upgrade-crash-${checkpoint}`;
    await assert.rejects(
      () => runServiceCommand(["upgrade", "--transaction-id", txId], env, {
        ...harness.deps,
        currentArtifactPath: () => artifactCand,
        onUpgradeCheckpoint: (cp) => {
          if (cp === checkpoint) {
            throw new DeploymentCrashInjectionError(cp, { staleLockPid: 2_000_000 });
          }
        },
      }),
      (err: unknown) => err instanceof DeploymentCrashInjectionError && err.checkpoint === checkpoint,
    );

    // Inspect interrupted state: non-terminal stage + dead lock => unknown.
    const interrupted = inspectDeploymentTransaction(paths, txId);
    assert.equal(interrupted.stage, expectedStage, `${checkpoint}: expected stage ${expectedStage}`);
    assert.equal(interrupted.status, "unknown", `${checkpoint}: interrupted transaction must be unknown`);
    assert.equal(interrupted.lockHeld, false, `${checkpoint}: dead worker lock must not be held`);

    // Verify durable rollback capsule exists, is integrity-checked, keeps env mode 0600, and leaks zero secrets into JSON.
    const capsuleManifest = rollbackCapsuleManifestPath(paths, txId);
    assert.ok(existsSync(capsuleManifest), `${checkpoint}: rollback capsule manifest must exist`);
    const envBackupPath = join(rollbackCapsuleDir(paths, txId), "files", "environment.bak");
    assert.ok(existsSync(envBackupPath), `${checkpoint}: environment backup must exist`);
    if (process.platform !== "win32") assert.equal(statSync(envBackupPath).mode & 0o777, 0o600, `${checkpoint}: environment backup must stay mode 0600`);
    assert.equal(readFileSync(capsuleManifest, "utf8").includes("super-secret-reviewer-value"), false, "manifest must never contain secrets");
    assert.equal(
      readFileSync(join(stateDir, `deployment.${txId}.json`), "utf8").includes("super-secret-reviewer-value"),
      false,
      "journal JSON must never contain secrets",
    );
    const loadedCapsule = loadRollbackCapsule(paths, txId);
    assert.equal(loadedCapsule.previous.buildId, "3a774a21f59d9177");

    // Forward recovery for the SAME deployment ID.
    const recoveryHarness = createFakeSystemdHarness(harness.isActive());
    const recovered = await recoverDeployment(paths, txId, recoveryHarness.deps, env);
    assert.equal(recovered.deploymentId, txId);
    assert.equal(recovered.resumedFromStage, expectedStage);
    assert.equal(recovered.outcome, "committed");
    assert.equal(recovered.activeBuildId, "07ec3d9f4894e2ec");
    assert.equal(recovered.legacyWithoutRollbackCapsule, false);
    if (expectAlreadyReadyNoRestart) {
      assert.equal(
        recoveryHarness.commands.some((cmd) => cmd[0] === "enable" && cmd[1] === "--now"),
        false,
        "after_ready_before_commit recovery should commit without unnecessarily restarting an already-ready candidate",
      );
    }
    const afterCommit = inspectDeploymentTransaction(paths, txId);
    assert.equal(afterCommit.status, "commit");
    assert.equal(afterCommit.stage, "commit");
    assert.equal(afterCommit.installedBuildId, "07ec3d9f4894e2ec");
  }

  // ── 4. Crash after `stop` + candidate activation failure => exact durable capsule rollback ──
  {
    const { env, envFile } = makeTestEnv(root, "crash-stop-rollback");
    const paths = servicePaths(env);
    const originalEnvContents = readFileSync(envFile, "utf8");
    const harness = createFakeSystemdHarness(true);
    await runServiceCommand(["install"], env, { ...harness.deps, currentArtifactPath: () => artifactPrev });
    const originalUnitContents = readFileSync(paths.unitPath, "utf8");
    const originalServiceJson = readFileSync(paths.statePath, "utf8");

    const txId = "systemd-upgrade-crash-stop-rollback";
    await assert.rejects(
      () => runServiceCommand(["upgrade", "--transaction-id", txId], env, {
        ...harness.deps,
        currentArtifactPath: () => artifactCand,
        onUpgradeCheckpoint: (cp) => {
          if (cp === "after_stop") {
            // Simulate an environment mutation that occurred during upgrade before crash.
            writeFileSync(envFile, `${originalEnvContents}MUTATED_BY_CANDIDATE=1\n`, { mode: 0o600 });
            throw new DeploymentCrashInjectionError(cp, { staleLockPid: 2_000_000 });
          }
        },
      }),
      DeploymentCrashInjectionError,
    );

    // Tamper check on capsule: verify loadRollbackCapsule fails closed on corruption (then restore).
    const envBakPath = join(rollbackCapsuleDir(paths, txId), "files", "environment.bak");
    const realEnvBak = readFileSync(envBakPath, "utf8");
    writeFileSync(envBakPath, "tampered", { mode: 0o600 });
    assert.throws(() => loadRollbackCapsule(paths, txId), /checksum mismatch/i);
    writeFileSync(envBakPath, realEnvBak, { mode: 0o600 });

    const recoveryHarness = createFakeSystemdHarness(false);
    const recovered = await recoverDeployment(paths, txId, {
      ...recoveryHarness.deps,
      waitForReady: async (_p, expected) => {
        if (expected.buildId === "07ec3d9f4894e2ec") {
          throw new Error("candidate failed /core-readyz");
        }
      },
    }, env);
    assert.equal(recovered.outcome, "rolled_back");
    assert.equal(recovered.activeBuildId, "3a774a21f59d9177");
    assert.equal(recovered.legacyWithoutRollbackCapsule, false);
    assert.equal(readFileSync(paths.unitPath, "utf8"), originalUnitContents, "capsule rollback must restore exact prior unit file");
    assert.equal(readFileSync(paths.statePath, "utf8"), originalServiceJson, "capsule rollback must restore exact prior service.json");
    assert.equal(readFileSync(envFile, "utf8"), originalEnvContents, "capsule rollback must restore exact prior environment file");
    if (process.platform !== "win32") assert.equal(statSync(envFile).mode & 0o777, 0o600, "restored environment file must remain mode 0600");
    assert.equal(inspectDeploymentTransaction(paths, txId).status, "rollback");
  }

  // ── 5. Legacy interrupted transaction WITHOUT rollback capsule (matches real host incident) ──
  for (const mode of ["forward_commit", "legacy_rollback"] as const) {
    const { env, stateDir } = makeTestEnv(root, `legacy-${mode}`);
    const paths = servicePaths(env);
    const harness = createFakeSystemdHarness(true);
    await runServiceCommand(["install"], env, { ...harness.deps, currentArtifactPath: () => artifactPrev });
    const txId = `systemd-upgrade-1795463941226-2479440-${mode}`;
    await assert.rejects(
      () => runServiceCommand(["upgrade", "--transaction-id", txId], env, {
        ...harness.deps,
        currentArtifactPath: () => artifactCand,
        onUpgradeCheckpoint: (cp) => {
          if (cp === "after_stop") throw new DeploymentCrashInjectionError(cp, { staleLockPid: 2_000_000 });
        },
      }),
      DeploymentCrashInjectionError,
    );
    // Strip rollback capsule directory and journal field to replicate a pre-capsule legacy transaction.
    rmSync(join(stateDir, "deployments"), { recursive: true, force: true });
    const journalPath = join(stateDir, `deployment.${txId}.json`);
    const legacyJournal = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
    delete legacyJournal.rollbackCapsule;
    writeFileSync(journalPath, `${JSON.stringify(legacyJournal, null, 2)}\n`, { mode: 0o600 });

    assert.equal(inspectDeploymentTransaction(paths, txId).status, "unknown");
    assert.equal(inspectDeploymentTransaction(paths, txId).stage, "stop");

    const recoveryHarness = createFakeSystemdHarness(false);
    const result = await recoverDeployment(paths, txId, {
      ...recoveryHarness.deps,
      waitForReady: async (_p, expected) => {
        if (mode === "legacy_rollback" && expected.buildId === "07ec3d9f4894e2ec") {
          throw new Error("candidate failed readiness on legacy tx");
        }
      },
    }, env);

    assert.equal(result.legacyWithoutRollbackCapsule, true);
    if (mode === "forward_commit") {
      assert.equal(result.outcome, "committed");
      assert.equal(result.activeBuildId, "07ec3d9f4894e2ec");
      assert.equal(result.legacyRollbackUsed, false);
      assert.equal(inspectDeploymentTransaction(paths, txId).status, "commit");
    } else {
      assert.equal(result.outcome, "rolled_back");
      assert.equal(result.activeBuildId, "3a774a21f59d9177");
      assert.equal(result.legacyRollbackUsed, true);
      assert.ok(result.limitation && /predates durable rollback capsules/i.test(result.limitation));
      assert.equal(inspectDeploymentTransaction(paths, txId).status, "rollback");
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log("deployment-recovery.test.ts: all assertions passed");
