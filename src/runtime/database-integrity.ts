/**
 * IntegrityScanSupervisor — out-of-process PRAGMA quick_check diagnostic
 * recomposed around three explicit responsibilities (K-148-008):
 *   1. ChildProcessLifecycle  — generation-stamped child spawn, SIGTERM ->
 *                               SIGKILL escalation, and confirmed exit await.
 *   2. IntegrityResultValidator — validates IPC payload shape, suppresses
 *                                 duplicate/stale-generation results, and
 *                                 enforces a post-IPC exit grace deadline.
 *   3. IntegrityHealthProjection — projects DatabaseIntegrityStatus and
 *                                  guards single-flight lock release by exact
 *                                  scan generation identity.
 *
 * Linux POSIX fcntl WAL-lock safety:
 * Running the read-only SQLite connection in a forked child process gives the
 * diagnostic its own PID and completely isolates its POSIX `-shm` lock table
 * from `kontrol-core`.
 */
import { fork, type ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { ServerConfig } from "../config.js";
import { databasePath } from "../db/client.js";

export type IntegrityProcessLifecycle =
  | "idle"
  | "running"
  | "exited_cleanly"
  | "terminated_abnormally"
  | "termination_unconfirmed";

export interface DatabaseIntegrityStatus {
  ok: boolean;
  status: "pending" | "healthy" | "degraded";
  processLifecycle: IntegrityProcessLifecycle;
  checkedAt: string | undefined;
  detail: string;
  durationMs: number;
  timedOut: boolean;
}

export interface IntegrityScanSupervisorOptions {
  /** Override child module path for fault-injection tests. */
  workerModulePath?: string;
  /** Optional child spawner override for deterministic fault-injection tests (K-149-005). */
  spawnChild?: (modulePath: string, env: Record<string, string>) => ChildProcess;
  /** Grace period after SIGTERM before escalating to SIGKILL (default 400ms). */
  sigtermGraceMs?: number;
  /** Grace period after receiving an IPC result for the child to exit cleanly (default 500ms). */
  postIpcExitGraceMs?: number;
  /** Upper bound waiting for OS exit notification after SIGKILL (default 2000ms). */
  sigkillExitWaitMs?: number;
  /** Skip automatic initial scan + interval timer (manual `refresh()` only; useful for deterministic tests). */
  manualOnly?: boolean;
}

export interface ValidatedIntegrityResult {
  ok: boolean;
  detail: string;
  durationMs?: number;
  timedOut?: boolean;
}

export function validateIntegrityIpcResult(raw: unknown): ValidatedIntegrityResult | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as { ok?: unknown; detail?: unknown; durationMs?: unknown };
  if (typeof obj.ok !== "boolean") return undefined;
  return {
    ok: obj.ok,
    detail: typeof obj.detail === "string" && obj.detail.length > 0
      ? obj.detail
      : (obj.ok ? "ok" : "quick_check returned no detail"),
    durationMs: typeof obj.durationMs === "number" && Number.isFinite(obj.durationMs)
      ? Math.max(0, Math.round(obj.durationMs))
      : undefined,
  };
}

export function createDatabaseIntegrityMonitor(
  config: ServerConfig,
  options: IntegrityScanSupervisorOptions = {},
) {
  const INTEGRITY_INTERVAL_MS = config.integrityIntervalMs;
  const INTEGRITY_DEADLINE_MS = config.integrityDeadlineMs;
  const SIGTERM_GRACE_MS = options.sigtermGraceMs ?? 400;
  const POST_IPC_EXIT_GRACE_MS = options.postIpcExitGraceMs ?? 500;
  const SIGKILL_EXIT_WAIT_MS = options.sigkillExitWaitMs ?? 2_000;

  // ── 3. IntegrityHealthProjection ──────────────────────────────────────────
  const databaseIntegrity: DatabaseIntegrityStatus = {
    ok: false,
    status: "pending",
    processLifecycle: "idle",
    checkedAt: undefined,
    detail: "integrity check pending",
    durationMs: 0,
    timedOut: false,
  };

  let scanGenerationCounter = 0;
  let activeGeneration = 0;
  let activeChild: ChildProcess | undefined;
  type TerminationOutcome = { confirmedExit: boolean; escalatedToSigkill: boolean };
  let activeTermination: { generation: number; promise: Promise<TerminationOutcome> } | undefined;
  let activeScanRunning = false;
  let stopped = false;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  const trackTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const t = setTimeout(() => {
      activeTimers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    activeTimers.add(t);
    return t;
  };

  const clearTrackedTimer = (t: ReturnType<typeof setTimeout> | undefined): void => {
    if (!t) return;
    clearTimeout(t);
    activeTimers.delete(t);
  };

  const recordProjection = (
    generation: number,
    startedAt: number,
    result: ValidatedIntegrityResult,
  ): void => {
    // Stale generation callbacks NEVER overwrite a newer generation's health state.
    if (generation !== activeGeneration) return;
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

  const releaseScanForGeneration = (generation: number): void => {
    // K-148-008: A delayed callback from a prior generation MUST NEVER clear
    // the current generation's single-flight lock or child reference.
    if (generation !== activeGeneration) return;
    activeChild = undefined;
    if (activeTermination?.generation === generation) activeTermination = undefined;
    activeScanRunning = false;
  };

  // ── 1. ChildProcessLifecycle ──────────────────────────────────────────────
  const terminateAndAwaitExit = (
    child: ChildProcess,
  ): Promise<{ confirmedExit: boolean; escalatedToSigkill: boolean }> =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve({ confirmedExit: true, escalatedToSigkill: false });
        return;
      }
      let settled = false;
      let escalatedToSigkill = false;
      let sigtermTimer: ReturnType<typeof setTimeout> | undefined;
      let sigkillWaitTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (confirmedExit: boolean) => {
        if (settled) return;
        settled = true;
        clearTrackedTimer(sigtermTimer);
        clearTrackedTimer(sigkillWaitTimer);
        child.removeListener("exit", onExit);
        resolve({ confirmedExit, escalatedToSigkill });
      };
      const onExit = () => finish(true);
      child.once("exit", onExit);
      sigtermTimer = trackTimer(() => {
        if (child.exitCode !== null || child.signalCode !== null) {
          finish(true);
          return;
        }
        escalatedToSigkill = true;
        try { child.kill("SIGKILL"); } catch { /* already exited */ }
        // K-149-005: Wait for confirmed OS exit AFTER SIGKILL. If the timer expires
        // without an OS `exit` event, report `confirmedExit: false` so the supervisor
        // holds single-flight instead of pretending termination succeeded.
        sigkillWaitTimer = trackTimer(() => finish(false), SIGKILL_EXIT_WAIT_MS);
      }, SIGTERM_GRACE_MS);
      try {
        child.kill("SIGTERM");
      } catch {
        // A thrown signal request is NOT exit evidence. Only a positively absent
        // process (or one already known to have exited) may release the fence.
        const confirmedGone = child.pid === undefined
          || child.exitCode !== null
          || child.signalCode !== null;
        finish(confirmedGone);
      }
    });

  // ── Supervisor entry point ────────────────────────────────────────────────
  const refreshDatabaseIntegrity = (): void => {
    if (stopped || activeScanRunning) return;
    const generation = ++scanGenerationCounter;
    activeGeneration = generation;
    const startedAt = performance.now();
    const isTs = import.meta.url.endsWith(".ts");
    const modulePath = options.workerModulePath ?? fileURLToPath(
      new URL(isTs ? "../database-integrity-worker.ts" : "../database-integrity-worker.js", import.meta.url),
    );
    const childEnv = {
      PATH: process.env.PATH ?? "",
      KONTROL_INTEGRITY_DB_PATH: databasePath(config.stateDir),
      KONTROL_INTEGRITY_DELAY_MS: String(config.integrityTestDelayMs ?? 0),
    };

    let child: ChildProcess;
    try {
      if (options.spawnChild) {
        child = options.spawnChild(modulePath, childEnv);
      } else {
        child = fork(modulePath, [], {
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          execArgv: isTs ? process.execArgv : [],
          env: childEnv,
        });
        child.unref();
      }
    } catch (error) {
      databaseIntegrity.processLifecycle = "terminated_abnormally";
      recordProjection(generation, startedAt, {
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    activeScanRunning = true;
    activeChild = child;
    databaseIntegrity.processLifecycle = "running";

    let resultRecorded = false;
    let terminating = false;
    let postIpcGraceTimer: ReturnType<typeof setTimeout> | undefined;

    const recordOnce = (result: ValidatedIntegrityResult): void => {
      if (resultRecorded || generation !== activeGeneration) return;
      resultRecorded = true;
      recordProjection(generation, startedAt, result);
    };

    const terminateForGeneration = (): Promise<TerminationOutcome> => {
      if (activeTermination?.generation === generation) return activeTermination.promise;
      const promise = terminateAndAwaitExit(child);
      activeTermination = { generation, promise };
      return promise;
    };

    const escalateTermination = (): void => {
      if (terminating) return;
      terminating = true;
      void terminateForGeneration().then(({ confirmedExit }) => {
        clearTrackedTimer(scanDeadlineTimer);
        clearTrackedTimer(postIpcGraceTimer);
        if (confirmedExit) {
          if (generation === activeGeneration) {
            databaseIntegrity.processLifecycle = "terminated_abnormally";
          }
          releaseScanForGeneration(generation);
          return;
        }
        // K-149-005: Unconfirmed termination MUST NOT release single-flight lock.
        // Mark explicit degraded/unconfirmed lifecycle until OS exit is observed.
        if (generation === activeGeneration) {
          databaseIntegrity.processLifecycle = "termination_unconfirmed";
          databaseIntegrity.ok = false;
          databaseIntegrity.status = "degraded";
          databaseIntegrity.detail = "integrity worker termination unconfirmed after SIGKILL; single-flight lock held";
          databaseIntegrity.checkedAt = new Date().toISOString();
        }
      });
    };

    const scanDeadlineTimer = trackTimer(() => {
      recordOnce({
        ok: false,
        detail: `quick_check exceeded ${INTEGRITY_DEADLINE_MS}ms diagnostic deadline`,
        durationMs: INTEGRITY_DEADLINE_MS,
        timedOut: true,
      });
      escalateTermination();
    }, INTEGRITY_DEADLINE_MS);

    // ── 2. IntegrityResultValidator ─────────────────────────────────────────
    child.on("message", (raw: unknown) => {
      if (generation !== activeGeneration || resultRecorded) return;
      const validated = validateIntegrityIpcResult(raw);
      if (!validated) return;
      recordOnce(validated);
      // K-148-008: Do NOT clear single-flight or abandon exit supervision on IPC!
      // Start a bounded post-IPC exit grace deadline so a child that hangs after
      // sending IPC is terminated and confirmed exited before releasing single-flight.
      clearTrackedTimer(scanDeadlineTimer);
      if (child.exitCode === null && child.signalCode === null && !postIpcGraceTimer) {
        postIpcGraceTimer = trackTimer(() => {
          escalateTermination();
        }, POST_IPC_EXIT_GRACE_MS);
      }
    });

    child.once("error", (error) => {
      clearTrackedTimer(scanDeadlineTimer);
      clearTrackedTimer(postIpcGraceTimer);
      recordOnce({ ok: false, detail: error instanceof Error ? error.message : String(error) });
      escalateTermination();
    });

    child.once("exit", (code, signal) => {
      clearTrackedTimer(scanDeadlineTimer);
      clearTrackedTimer(postIpcGraceTimer);
      if (generation === activeGeneration) {
        databaseIntegrity.processLifecycle = !terminating && code === 0 && !signal
          ? "exited_cleanly"
          : "terminated_abnormally";
      }
      if (!resultRecorded) {
        recordOnce({ ok: false, detail: `integrity worker exited without a result (code ${code})` });
      }
      releaseScanForGeneration(generation);
    });
  };

  let databaseIntegrityTimer: ReturnType<typeof setInterval> | undefined;
  if (!options.manualOnly) {
    refreshDatabaseIntegrity();
    databaseIntegrityTimer = setInterval(refreshDatabaseIntegrity, INTEGRITY_INTERVAL_MS);
    databaseIntegrityTimer.unref?.();
  }

  /** Stop the supervisor: clear ALL timers and await confirmed termination of any live child. */
  async function stop(): Promise<void> {
    stopped = true;
    if (databaseIntegrityTimer) {
      clearInterval(databaseIntegrityTimer);
      databaseIntegrityTimer = undefined;
    }
    for (const t of [...activeTimers]) {
      clearTimeout(t);
      activeTimers.delete(t);
    }
    const child = activeChild;
    const gen = activeGeneration;
    if (child) {
      child.removeAllListeners("message");
      child.removeAllListeners("error");
      const termination = activeTermination?.generation === gen
        ? activeTermination.promise
        : terminateAndAwaitExit(child);
      const { confirmedExit } = await termination;
      if (confirmedExit) {
        if (gen === activeGeneration) {
          databaseIntegrity.processLifecycle = "terminated_abnormally";
        }
        releaseScanForGeneration(gen);
      } else if (gen === activeGeneration) {
        databaseIntegrity.processLifecycle = "termination_unconfirmed";
        databaseIntegrity.status = "degraded";
        databaseIntegrity.ok = false;
      }
    } else {
      activeScanRunning = false;
    }
  }

  return {
    state: databaseIntegrity,
    refresh: refreshDatabaseIntegrity,
    stop,
    isScanActive: () => activeScanRunning,
    getActiveGeneration: () => activeGeneration,
  };
}
