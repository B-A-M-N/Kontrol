import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./server.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { createEventStore } from "./event-log.js";
import { createDatabaseIntegrityMonitor, validateIntegrityIpcResult } from "./runtime/database-integrity.js";
import { createRuntimeIdentityRecord, removeRuntimeIdentity, writeRuntimeIdentity } from "./runtime-identity.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-integrity-root-"));
const stateDir = mkdtempSync(join(tmpdir(), "kontrol-integrity-state-"));
const worktreeRoot = mkdtempSync(join(tmpdir(), "kontrol-integrity-worktrees-"));
const configDir = mkdtempSync(join(tmpdir(), "kontrol-integrity-config-"));
const config = loadConfig({
  KONTROL_CONFIG_DIR: configDir,
  KONTROL_ALLOWED_ROOTS: root,
  KONTROL_STATE_DIR: stateDir,
  KONTROL_WORKTREE_ROOT: worktreeRoot,
  KONTROL_AUTH_MODE: "tunnel",
  KONTROL_ACP_ENABLED: "false",
  // Database-integrity suite: not exercising the approval boundary.
  KONTROL_POLICY_MODE: "allow",
  KONTROL_LOG_LEVEL: "error",
  KONTROL_DIAGNOSTICS_SECRET: "integrity-test-secret",
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const previousDelay = process.env.KONTROL_INTEGRITY_TEST_DELAY_MS;
process.env.KONTROL_INTEGRITY_TEST_DELAY_MS = "6000";
const running = createServer(config);
const httpServer = running.app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => httpServer.once("listening", resolve));
const address = httpServer.address();
assert.ok(address && typeof address === "object");
const baseUrl = `http://127.0.0.1:${address.port}`;
const runtimeIdentity = createRuntimeIdentityRecord({}, "server-integrity-test");
writeRuntimeIdentity(stateDir, runtimeIdentity);

try {
  // 1. Live server health/core-readyz never stalls behind slow diagnostic scan.
  const startedAt = performance.now();
  const [health, coreReady] = await Promise.all([
    fetch(`${baseUrl}/healthz`),
    fetch(`${baseUrl}/core-readyz`),
  ]);
  const elapsedMs = performance.now() - startedAt;
  assert.equal(health.status, 200);
  assert.equal(coreReady.status, 200, await coreReady.clone().text());
  assert.ok(elapsedMs < 1_500, `health/readiness stalled behind diagnostic scan (${Math.round(elapsedMs)}ms)`);

  // 2. K-148-008: IntegrityScanSupervisor fault-injection & lifecycle invariants
  const faultDir = mkdtempSync(join(tmpdir(), "kontrol-integrity-faults-"));
  try {
    // 2a. Validator rejects malformed IPC payloads
    assert.equal(validateIntegrityIpcResult(null), undefined);
    assert.equal(validateIntegrityIpcResult("ok"), undefined);
    assert.equal(validateIntegrityIpcResult({ detail: "missing ok" }), undefined);
    assert.deepEqual(validateIntegrityIpcResult({ ok: true, detail: "ok", durationMs: 12 }), {
      ok: true,
      detail: "ok",
      durationMs: 12,
    });

    // 2b. Child sends duplicate IPC results AND hangs after IPC -> terminated via post-IPC grace deadline!
    const hangAfterIpcScript = join(faultDir, "hang-after-ipc.mjs");
    writeFileSync(hangAfterIpcScript, `
      process.on("SIGTERM", () => { /* ignore SIGTERM to exercise SIGKILL escalation */ });
      process.send?.({ ok: true, detail: "first-ok", durationMs: 5 });
      process.send?.({ ok: false, detail: "duplicate-must-be-ignored", durationMs: 99 });
      setInterval(() => {}, 10_000);
    `);
    const hangMon = createDatabaseIntegrityMonitor(
      { ...config, integrityDeadlineMs: 2_000 },
      {
        workerModulePath: hangAfterIpcScript,
        postIpcExitGraceMs: 150,
        sigtermGraceMs: 150,
        manualOnly: true,
      },
    );
    hangMon.refresh();
    assert.equal(hangMon.isScanActive(), true, "single-flight must be active while child is running");
    // Wait until post-IPC grace + SIGKILL escalation completes and child exits cleanly
    const waitHangEnd = Date.now() + 4_000;
    while (hangMon.isScanActive() && Date.now() < waitHangEnd) await sleep(50);
    assert.equal(hangMon.isScanActive(), false, "K-148-008: child hanging after IPC must be terminated and single-flight released after confirmed exit");
    assert.equal(hangMon.state.ok, true, "duplicate second IPC message must be ignored");
    assert.equal(hangMon.state.detail, "first-ok");
    assert.equal(hangMon.state.processLifecycle, "terminated_abnormally", "K-149-005: post-IPC hang requiring forced termination must surface abnormal processLifecycle separately from DB scan result");
    await hangMon.stop();

    // 2b2. K-149-005: Unconfirmed SIGKILL termination MUST hold single-flight lock and mark degraded/termination_unconfirmed
    const signalsSent: string[] = [];
    const zombieChild = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill(sig?: NodeJS.Signals) {
        signalsSent.push(String(sig ?? "SIGTERM"));
        return true;
      },
      unref() { return this; },
    });
    const unconfirmedMon = createDatabaseIntegrityMonitor(
      { ...config, integrityDeadlineMs: 80 },
      {
        spawnChild: () => zombieChild as unknown as ChildProcess,
        sigtermGraceMs: 60,
        sigkillExitWaitMs: 80,
        manualOnly: true,
      },
    );
    unconfirmedMon.refresh();
    assert.equal(unconfirmedMon.isScanActive(), true);
    await sleep(320);
    assert.deepEqual(signalsSent, ["SIGTERM", "SIGKILL"], "K-149-005: must escalate SIGTERM -> SIGKILL");
    assert.equal(unconfirmedMon.isScanActive(), true, "K-149-005: unconfirmed termination MUST NOT release single-flight lock");
    assert.equal(unconfirmedMon.state.processLifecycle, "termination_unconfirmed");
    assert.equal(unconfirmedMon.state.status, "degraded");
    // A second refresh while termination is unconfirmed MUST NOT spawn a second child!
    const genBeforeSecondRefresh = unconfirmedMon.getActiveGeneration();
    unconfirmedMon.refresh();
    assert.equal(unconfirmedMon.getActiveGeneration(), genBeforeSecondRefresh, "K-149-005: overlapping scan MUST be blocked while prior exit is unconfirmed");
    // Once OS eventually reaps the process and emits `exit`, single-flight releases cleanly.
    zombieChild.signalCode = "SIGKILL";
    zombieChild.emit("exit", null, "SIGKILL");
    assert.equal(unconfirmedMon.isScanActive(), false, "K-149-005: delayed OS exit must release single-flight lock");
    assert.equal(unconfirmedMon.state.processLifecycle, "terminated_abnormally");
    await unconfirmedMon.stop();

    // 2b3. K-150-006: a thrown SIGTERM request is not proof of exit; the fence must be held.
    const thrownSignals: string[] = [];
    const throwOnSigterm = Object.assign(new EventEmitter(), {
      pid: 424242,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill(sig?: NodeJS.Signals) {
        thrownSignals.push(String(sig ?? "SIGTERM"));
        if (sig === "SIGTERM") throw new Error("signal delivery failed");
        return true;
      },
      unref() { return this; },
    });
    const thrownMon = createDatabaseIntegrityMonitor(
      { ...config, integrityDeadlineMs: 80 },
      {
        spawnChild: () => throwOnSigterm as unknown as ChildProcess,
        sigtermGraceMs: 60,
        sigkillExitWaitMs: 80,
        manualOnly: true,
      },
    );
    thrownMon.refresh();
    assert.equal(thrownMon.isScanActive(), true);
    await sleep(200);
    assert.equal(thrownMon.isScanActive(), true, "K-150-006: a thrown SIGTERM must NOT release single-flight");
    assert.equal(thrownMon.state.processLifecycle, "termination_unconfirmed");
    throwOnSigterm.signalCode = "SIGKILL";
    throwOnSigterm.emit("exit", null, "SIGKILL");
    assert.equal(thrownMon.isScanActive(), false, "K-150-006: confirmed OS exit releases the fence");
    await thrownMon.stop();

    // 2b4. K-150-006: shutdown racing the timeout supervises the child once, not twice.
    const raceSignals: string[] = [];
    const raceChild = Object.assign(new EventEmitter(), {
      pid: 424243,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill(sig?: NodeJS.Signals) { raceSignals.push(String(sig ?? "SIGTERM")); return true; },
      unref() { return this; },
    });
    const raceMon = createDatabaseIntegrityMonitor(
      { ...config, integrityDeadlineMs: 60 },
      {
        spawnChild: () => raceChild as unknown as ChildProcess,
        sigtermGraceMs: 60,
        sigkillExitWaitMs: 80,
        manualOnly: true,
      },
    );
    raceMon.refresh();
    await raceMon.stop();
    assert.deepEqual(raceSignals, ["SIGTERM", "SIGKILL"], "K-150-006: timeout and shutdown share one termination promise");

    // 2c. Spawn failure -> degraded status, single-flight not stuck!
    const spawnFailMon = createDatabaseIntegrityMonitor(
      { ...config, integrityDeadlineMs: 1_000 },
      { workerModulePath: join(faultDir, "does-not-exist-worker.mjs"), manualOnly: true },
    );
    spawnFailMon.refresh();
    const waitFailEnd = Date.now() + 2_000;
    while (spawnFailMon.isScanActive() && Date.now() < waitFailEnd) await sleep(50);
    assert.equal(spawnFailMon.isScanActive(), false, "K-148-008: failed spawn must not leave single-flight stuck");
    assert.equal(spawnFailMon.state.status, "degraded");
    await spawnFailMon.stop();

    // 2d. Shutdown during active scan -> clears all timers and terminates child cleanly!
    const slowHangScript = join(faultDir, "slow-hang.mjs");
    writeFileSync(slowHangScript, `setInterval(() => {}, 10_000);`);
    const shutdownMon = createDatabaseIntegrityMonitor(
      { ...config, integrityDeadlineMs: 5_000 },
      { workerModulePath: slowHangScript, sigtermGraceMs: 100, manualOnly: true },
    );
    shutdownMon.refresh();
    assert.equal(shutdownMon.isScanActive(), true);
    await shutdownMon.stop();
    assert.equal(shutdownMon.isScanActive(), false, "K-148-008: stop() during active scan must terminate child and clear single-flight");

    // 2e. Sustained concurrent writes + repeated out-of-process integrity scans -> WAL/SHM FD stability!
    const walStateDir = mkdtempSync(join(tmpdir(), "kontrol-integrity-wal-"));
    const walDb = openDatabase(walStateDir);
    const walEvents = createEventStore(walDb);
    const walMon = createDatabaseIntegrityMonitor(
      { ...config, stateDir: walStateDir, integrityDeadlineMs: 5_000, integrityTestDelayMs: 0 },
      { manualOnly: true },
    );
    try {
      for (let round = 0; round < 5; round++) {
        walEvents.appendEvent({ sessionId: `sess_${round}`, type: "integrity.test", payload: { round } });
        walMon.refresh();
        const deadline = Date.now() + 5_000;
        while (walMon.isScanActive() && Date.now() < deadline) await sleep(40);
        assert.equal(walMon.state.ok, true, `round ${round}: out-of-process quick_check must succeed under concurrent writes`);
      }
      // Verify /proc/self/fd on Linux shows ZERO "(deleted)" WAL/SHM descriptors for walStateDir!
      if (process.platform === "linux") {
        const fds = readdirSync("/proc/self/fd");
        const deletedWal = fds.filter((fd) => {
          try {
            const target = readlinkSync(`/proc/self/fd/${fd}`);
            return target.includes(walStateDir) && target.includes("(deleted)");
          } catch {
            return false;
          }
        });
        assert.equal(deletedWal.length, 0, `K-148-008: sustained integrity scans MUST NOT unlink live WAL/SHM FDs (${deletedWal.join(",")})`);
      }
    } finally {
      await walMon.stop();
      walDb.close();
      rmSync(walStateDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(faultDir, { recursive: true, force: true });
  }

  console.log("server-integrity.test.ts: all K-148-008 lifecycle, fault-injection & WAL/SHM stability assertions passed");
} finally {
  await running.drain();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  removeRuntimeIdentity(stateDir, runtimeIdentity.instanceId);
  if (previousDelay === undefined) delete process.env.KONTROL_INTEGRITY_TEST_DELAY_MS;
  else process.env.KONTROL_INTEGRITY_TEST_DELAY_MS = previousDelay;
}
