/**
 * DatabaseIntegrityMonitor: true out-of-process PRAGMA quick_check diagnostic.
 *
 * IMPORTANT (Linux POSIX fcntl WAL-lock safety):
 * SQLite WAL shared-memory locks (`-shm`) use POSIX `fcntl` byte-range locks,
 * which the Linux kernel binds per-PID and releases across ALL open descriptors
 * to the same inode whenever ANY descriptor to that file closes in the same PID.
 * Running a second SQLite connection in a `worker_threads.Worker` (same PID as
 * `kontrol-core`) drops the main server's WAL locks when the worker closes,
 * allowing external CLI processes to checkpoint and unlink `-wal`/`-shm` out
 * from under the live server. Running in a forked child process gives the
 * diagnostic its own PID and completely isolates its POSIX lock table.
 */
import { fork, type ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { ServerConfig } from "../config.js";
import { databasePath } from "../db/client.js";

export interface DatabaseIntegrityStatus {
  ok: boolean;
  status: "pending" | "healthy" | "degraded";
  checkedAt: string | undefined;
  detail: string;
  durationMs: number;
  timedOut: boolean;
}

export function createDatabaseIntegrityMonitor(config: ServerConfig) {
  const INTEGRITY_INTERVAL_MS = config.integrityIntervalMs;
  const INTEGRITY_DEADLINE_MS = config.integrityDeadlineMs;
  const databaseIntegrity: DatabaseIntegrityStatus = {
    ok: false,
    status: "pending",
    checkedAt: undefined,
    detail: "integrity check pending",
    durationMs: 0,
    timedOut: false,
  };
  let integrityChild: ChildProcess | undefined;
  // Keep the single-flight guard set until a timed-out child has actually exited.
  let integrityScanActive = false;

  const terminateChild = (child: ChildProcess): Promise<void> =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already exited */ }
        resolve();
      }, 400);
      timer.unref?.();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try { child.kill("SIGTERM"); } catch {
        clearTimeout(timer);
        resolve();
      }
    });

  const refreshDatabaseIntegrity = (): void => {
    if (integrityScanActive) return;
    const startedAt = performance.now();
    const isTs = import.meta.url.endsWith(".ts");
    const workerModule = isTs
      ? "../database-integrity-worker.ts"
      : "../database-integrity-worker.js";
    const modulePath = fileURLToPath(new URL(workerModule, import.meta.url));
    let child: ChildProcess;
    try {
      child = fork(modulePath, [], {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        execArgv: isTs ? process.execArgv : [],
        env: {
          PATH: process.env.PATH ?? "",
          KONTROL_INTEGRITY_DB_PATH: databasePath(config.stateDir),
          KONTROL_INTEGRITY_DELAY_MS: String(config.integrityTestDelayMs ?? 0),
        },
      });
      child.unref();
    } catch (error) {
      databaseIntegrity.ok = false;
      databaseIntegrity.status = "degraded";
      databaseIntegrity.detail = error instanceof Error ? error.message : String(error);
      databaseIntegrity.durationMs = Math.round(performance.now() - startedAt);
      databaseIntegrity.checkedAt = new Date().toISOString();
      databaseIntegrity.timedOut = false;
      console.warn(`[kontrol] database integrity diagnostic unavailable: ${databaseIntegrity.detail}`);
      return;
    }
    integrityScanActive = true;
    integrityChild = child;
    const releaseScan = (): void => {
      if (integrityChild === child) integrityChild = undefined;
      integrityScanActive = false;
    };
    let settled = false;
    const finish = (result: { ok: boolean; detail: string; durationMs?: number; timedOut?: boolean }): void => {
      if (settled) return;
      settled = true;
      databaseIntegrity.ok = result.ok;
      databaseIntegrity.status = result.ok ? "healthy" : "degraded";
      databaseIntegrity.detail = result.detail;
      databaseIntegrity.durationMs = result.durationMs ?? Math.round(performance.now() - startedAt);
      databaseIntegrity.checkedAt = new Date().toISOString();
      databaseIntegrity.timedOut = result.timedOut === true;
      if (!result.ok) {
        console.warn(`[kontrol] database integrity diagnostic degraded: ${result.detail}`);
      }
    };
    const deadline = setTimeout(() => {
      finish({
        ok: false,
        detail: `quick_check exceeded ${INTEGRITY_DEADLINE_MS}ms diagnostic deadline`,
        durationMs: INTEGRITY_DEADLINE_MS,
        timedOut: true,
      });
      void terminateChild(child).finally(releaseScan);
    }, INTEGRITY_DEADLINE_MS);
    deadline.unref?.();
    child.once("message", (raw: unknown) => {
      clearTimeout(deadline);
      const result = (raw && typeof raw === "object" ? raw : {}) as { ok?: boolean; detail?: string; durationMs?: number };
      finish({
        ok: result.ok === true,
        detail: result.detail ?? "quick_check returned no result",
        durationMs: result.durationMs,
      });
    });
    child.once("error", (error) => {
      clearTimeout(deadline);
      finish({ ok: false, detail: error instanceof Error ? error.message : String(error) });
      void terminateChild(child).finally(releaseScan);
    });
    child.once("exit", (code) => {
      clearTimeout(deadline);
      if (!settled) finish({ ok: false, detail: `integrity worker exited without a result (code ${code})` });
      releaseScan();
    });
  };

  refreshDatabaseIntegrity();
  const databaseIntegrityTimer = setInterval(refreshDatabaseIntegrity, INTEGRITY_INTERVAL_MS);
  databaseIntegrityTimer.unref?.();

  /** Stop the monitor: clear the timer and terminate a live scan child. */
  async function stop(): Promise<void> {
    clearInterval(databaseIntegrityTimer);
    if (integrityChild) {
      const child = integrityChild;
      integrityChild = undefined;
      integrityScanActive = false;
      child.removeAllListeners();
      child.unref();
      await terminateChild(child);
    }
  }

  return { state: databaseIntegrity, refresh: refreshDatabaseIntegrity, stop };
}
