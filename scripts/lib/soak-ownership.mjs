// K-REV-040: durable soak workload ownership, heartbeat tracking, and
// independent terminal reconciliation.
//
// A long-running endurance workload must never rely solely on its own signal
// handlers to finalize its receipt: SIGKILL, OOM kill, host reboot, or
// interactive session teardown can terminate the workload process without
// running JS cleanup. This module persists an owner lease containing the
// process-start token and host boot ID (preventing PID-reuse false positives),
// and lets a supervising controller independently reconcile a dead workload's
// receipt to a non-passing, release-ineligible terminal state while preserving
// its last valid checkpoint and distinguishing workload death from candidate
// server failure.
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";

export const SOAK_OWNER_SCHEMA_VERSION = 1;

export class StaleSoakOwnerError extends Error {
  constructor(message) {
    super(message);
    this.name = "StaleSoakOwnerError";
  }
}

export function defaultLockPathForReport(reportPath) {
  return `${reportPath}.owner.lock`;
}

/**
 * K-REV-056: OS-managed kernel advisory lock (`flock(2)` via util-linux
 * `flock`). The lock inode is NEVER unlinked during release or recovery,
 * eliminating stale-lock unlink races and partial-write lock corruption.
 * If the holder is SIGKILLed at any point, the OS immediately closes the FD
 * and releases LOCK_EX atomically.
 *
 * Production Linux soak and qualification paths MUST use this provider and
 * never silently fall back to a weaker user-space lock.
 */
export function createLinuxFlockLockProvider() {
  return {
    kind: "linux-kernel-flock",
    async withLock(lockPath, fn, { timeoutSeconds = 10 } = {}) {
      mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
      const child = spawn("flock", [
        "-x",
        "-w",
        String(timeoutSeconds),
        lockPath,
        "/bin/sh",
        "-c",
        "printf 'LOCKED\\n'; read _ || true",
      ], { stdio: ["pipe", "pipe", "pipe"] });

      let acquired = false;
      try {
        await new Promise((resolvePromise, rejectPromise) => {
          let stdoutBuf = "";
          let stderrBuf = "";
          child.stdout.setEncoding("utf8");
          child.stderr.setEncoding("utf8");
          const onData = (chunk) => {
            stdoutBuf += chunk;
            if (stdoutBuf.includes("LOCKED")) {
              cleanup();
              acquired = true;
              resolvePromise();
            }
          };
          const onErrData = (chunk) => {
            stderrBuf += chunk;
          };
          const onError = (err) => {
            cleanup();
            rejectPromise(new Error(`flock spawn failed for ${lockPath}: ${err.message}`));
          };
          const onExit = (code, signal) => {
            cleanup();
            rejectPromise(new Error(
              `flock failed to acquire ${lockPath} within ${timeoutSeconds}s (code=${code}, signal=${signal}): ${stderrBuf.trim()}`,
            ));
          };
          const cleanup = () => {
            child.stdout.off("data", onData);
            child.stderr.off("data", onErrData);
            child.off("error", onError);
            child.off("exit", onExit);
          };
          child.stdout.on("data", onData);
          child.stderr.on("data", onErrData);
          child.once("error", onError);
          child.once("exit", onExit);
        });
        return await fn();
      } finally {
        if (acquired) {
          await new Promise((resolvePromise) => {
            const done = () => resolvePromise();
            if (child.exitCode !== null || child.signalCode !== null) {
              resolvePromise();
              return;
            }
            child.once("exit", done);
            try { child.stdin.end("\n"); } catch { /* ignore */ }
            setTimeout(() => {
              try { child.kill("SIGKILL"); } catch { /* ignore */ }
              resolvePromise();
            }, 1_000).unref?.();
          });
        } else if (child.exitCode === null && child.signalCode === null) {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }
      }
    },
  };
}

/**
 * Portable exclusive lock provider for non-Linux smoke/test environments
 * (macOS, Windows) where util-linux `flock` is unavailable. Uses O_CREAT|O_EXCL
 * atomic file creation with owner-identity metadata, bounded contention wait,
 * and safe stale-owner recovery. Never selected by default on Linux.
 */
export function createPortableExclusiveLockProvider(providerDeps = {}) {
  return {
    kind: "portable-exclusive-file",
    async withLock(lockPath, fn, { timeoutSeconds = 10, deps = {} } = {}) {
      const effectiveDeps = { ...providerDeps, ...deps };
      mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
      const lockId = randomUUID();
      const deadline = Date.now() + Math.max(0, timeoutSeconds) * 1000;
      const bootId = effectiveDeps.currentBootId ?? getHostBootId(effectiveDeps.readFile, effectiveDeps.platform);
      const processStartToken = effectiveDeps.getProcessStartToken
        ? effectiveDeps.getProcessStartToken(process.pid)
        : getProcessStartToken(process.pid, effectiveDeps.readFile, effectiveDeps.platform, effectiveDeps.kill);
      const payload = JSON.stringify({
        lockId,
        pid: process.pid,
        processStartToken,
        bootId,
        acquiredAt: new Date().toISOString(),
      }) + "\n";

      let acquired = false;
      while (!acquired) {
        try {
          const fd = openSync(lockPath, "wx", 0o600);
          try {
            writeSync(fd, payload, null, "utf8");
          } finally {
            closeSync(fd);
          }
          acquired = true;
          break;
        } catch (error) {
          if (error?.code !== "EEXIST") {
            throw new Error(`portable soak lock failed for ${lockPath}: ${error?.message ?? error}`);
          }
        }

        // Check whether the existing lock holder is stale and safe to reclaim.
        const existing = readJsonSafe(lockPath);
        let reclaimable = false;
        if (existing.exists && existing.valid && existing.value && typeof existing.value === "object") {
          const liveness = inspectOwnerLiveness(existing.value, effectiveDeps);
          if (!liveness.alive) {
            reclaimable = true;
          }
        } else if (existing.exists && !existing.valid) {
          // Only reclaim an unreadable/partial lock file after a brief grace
          // window so we don't race a concurrent holder mid-write.
          try {
            const st = statSync(lockPath);
            if (Date.now() - st.mtimeMs >= 250) {
              reclaimable = true;
            }
          } catch {
            // File vanished between checks; retry acquisition.
          }
        }

        if (reclaimable) {
          const stalePath = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
          try {
            renameSync(lockPath, stalePath);
            try { unlinkSync(stalePath); } catch { /* best-effort cleanup */ }
            continue;
          } catch {
            // Another contender reclaimed or released it first; retry.
          }
        }

        if (Date.now() >= deadline) {
          throw new Error(`portable soak lock timed out acquiring ${lockPath} within ${timeoutSeconds}s`);
        }
        await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 20)));
      }

      try {
        return await fn();
      } finally {
        const current = readJsonSafe(lockPath);
        if (current.valid && current.value?.lockId === lockId) {
          try { unlinkSync(lockPath); } catch { /* already gone */ }
        }
      }
    },
  };
}

export function resolveDefaultSoakLockProvider({ platform = process.platform, lockProvider } = {}) {
  if (lockProvider && typeof lockProvider.withLock === "function") {
    return lockProvider;
  }
  if (platform === "linux") {
    return createLinuxFlockLockProvider();
  }
  return createPortableExclusiveLockProvider({ platform });
}

export async function withSoakLock(lockPath, fn, { timeoutSeconds = 10, lockProvider, platform = process.platform, deps = {} } = {}) {
  const provider = resolveDefaultSoakLockProvider({ platform, lockProvider: lockProvider ?? deps.lockProvider });
  return await provider.withLock(lockPath, fn, { timeoutSeconds, deps });
}

/**
 * K-REV-053 / K-REV-056: atomically acquire soak ownership under kernel flock.
 */
export async function acquireSoakOwnership({
  reportPath,
  leasePath = defaultLeasePathForReport(reportPath),
  lockPath = defaultLockPathForReport(reportPath),
  lease,
} = {}, deps = {}) {
  return await withSoakLock(lockPath, () => {
    const existingRead = readJsonSafe(leasePath);
    if (existingRead.valid && existingRead.value?.status === "running") {
      const liveness = inspectOwnerLiveness(existingRead.value, deps);
      if (liveness.alive) {
        throw new Error(
          `[beta-soak] REFUSED: live soak run ${existingRead.value.runId} (pid=${existingRead.value.pid}) already owns ${reportPath}`,
        );
      }
    }
    atomicWriteJson(leasePath, lease);
    return lease;
  }, { lockProvider: deps.lockProvider, platform: deps.platform, deps });
}

/**
 * K-REV-053 / K-REV-056: fenced checkpoint writer under kernel flock.
 */
export async function writeOwnedSoakCheckpoint({
  reportPath,
  leasePath = defaultLeasePathForReport(reportPath),
  lockPath = defaultLockPathForReport(reportPath),
  runId,
  report,
  lease,
} = {}, deps = {}) {
  return await withSoakLock(lockPath, () => {
    const currentRead = readJsonSafe(leasePath);
    if (!currentRead.valid || !currentRead.value) {
      throw new StaleSoakOwnerError(`Soak ownership lease missing or unreadable at ${leasePath}; refusing write for run ${runId}`);
    }
    if (currentRead.value.runId !== runId) {
      throw new StaleSoakOwnerError(
        `Stale soak writer fenced: lease owned by ${currentRead.value.runId}, refusing write from ${runId}`,
      );
    }
    if (currentRead.value.status !== "running") {
      throw new StaleSoakOwnerError(
        `Stale soak writer fenced: lease ${runId} is already terminal (${currentRead.value.status})`,
      );
    }
    atomicWriteJson(reportPath, report);
    atomicWriteJson(leasePath, lease);
  }, { lockProvider: deps.lockProvider, platform: deps.platform, deps });
}

export function getHostBootId(readFile = readFileSync, platform = process.platform) {
  if (platform !== "linux") {
    return `non-linux:${hostname()}`;
  }
  try {
    return readFile("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "unknown-boot";
  }
}

export function getProcessStartToken(pid, readFile = readFileSync, platform = process.platform, killFn = process.kill) {
  if (!Number.isInteger(pid) || pid < 2) return null;
  if (platform !== "linux") {
    return isPidPresent(pid, killFn) ? `non-linux-pid:${pid}` : null;
  }
  try {
    const stat = readFile(`/proc/${pid}/stat`, "utf8");
    const closingParen = stat.lastIndexOf(")");
    if (closingParen < 0) return null;
    const startTicks = stat.slice(closingParen + 2).trim().split(/\s+/)[19];
    return startTicks ? `proc:${startTicks}` : null;
  } catch {
    return null;
  }
}

export function isPidPresent(pid, killFn = process.kill) {
  if (!Number.isInteger(pid) || pid < 2) return false;
  try {
    killFn(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * Evaluate whether the process recorded in `lease` is still the exact same
 * live process. Checks host boot ID, PID existence, and /proc/<pid>/stat
 * start token on Linux (or platform-appropriate process identity off Linux)
 * so host reboots and PID reuse never spoof liveness.
 */
export function inspectOwnerLiveness(lease, deps = {}) {
  const readFile = deps.readFile ?? readFileSync;
  const killFn = deps.kill ?? process.kill;
  const platform = deps.platform ?? process.platform;
  const currentBootId = deps.currentBootId ?? getHostBootId(readFile, platform);

  if (!lease || typeof lease !== "object") {
    return { alive: false, reason: "missing_lease", bootIdChanged: false, pidReused: false };
  }
  if (lease.bootId && currentBootId && lease.bootId !== currentBootId) {
    return { alive: false, reason: "host_rebooted", bootIdChanged: true, pidReused: false };
  }
  if (!isPidPresent(lease.pid, killFn)) {
    return { alive: false, reason: "owner_process_dead", bootIdChanged: false, pidReused: false };
  }
  const currentStartToken = deps.getProcessStartToken
    ? deps.getProcessStartToken(lease.pid)
    : getProcessStartToken(lease.pid, readFile, platform, killFn);
  if (!lease.processStartToken || !currentStartToken || currentStartToken !== lease.processStartToken) {
    return { alive: false, reason: "pid_reused", bootIdChanged: false, pidReused: true };
  }
  return { alive: true, reason: "alive", bootIdChanged: false, pidReused: false };
}

export function defaultLeasePathForReport(reportPath) {
  return `${reportPath}.owner.json`;
}

export function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tempPath, filePath);
}

export function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return { exists: false, valid: false, value: undefined };
  try {
    const raw = readFileSync(filePath, "utf8");
    return { exists: true, valid: true, value: JSON.parse(raw) };
  } catch (error) {
    return {
      exists: true,
      valid: false,
      value: undefined,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function createSoakOwnerLease({
  runId = randomUUID(),
  pid = process.pid,
  candidateBuildId,
  targetUrl,
  deploymentSubject,
  startedAt = new Date().toISOString(),
  requestedDeadlineAt,
  reportPath,
  env = process.env,
} = {}, deps = {}) {
  const readFile = deps.readFile ?? readFileSync;
  const platform = deps.platform ?? process.platform;
  const killFn = deps.kill ?? process.kill;
  const bootId = deps.currentBootId ?? getHostBootId(readFile, platform);
  const processStartToken = deps.getProcessStartToken
    ? deps.getProcessStartToken(pid)
    : getProcessStartToken(pid, readFile, platform, killFn);
  const systemdUnit = env.KONTROL_SOAK_SYSTEMD_UNIT || undefined;
  const invocationId = env.INVOCATION_ID || undefined;
  return {
    schemaVersion: SOAK_OWNER_SCHEMA_VERSION,
    runId,
    pid,
    processStartToken,
    bootId,
    candidateBuildId,
    targetUrl,
    deploymentSubject,
    reportPath,
    supervisorOwnership: {
      kind: systemdUnit || invocationId ? "systemd" : "manual",
      ...(systemdUnit ? { unitName: systemdUnit } : {}),
      ...(invocationId ? { invocationId } : {}),
    },
    startedAt,
    requestedDeadlineAt,
    lastHeartbeatAt: startedAt,
    lastCompletedIteration: 0,
    status: "running",
  };
}

/**
 * Reconcile a soak report against its durable owner lease.
 *
 * - If the owner process is still alive (matching bootId + PID + start token),
 *   returns `{ reconciled: false, alive: true, status: "running" }`.
 * - If the report is already in a terminal state (`passed`, `failed`,
 *   `interrupted`, `terminated_abnormally`), returns without rewriting it.
 * - If the report is still `running` (or was corrupted mid-write) and the
 *   owner process is dead, writes a non-passing terminal state
 *   (`terminated_abnormally`, `releaseIneligible: true`), preserves the last
 *   checkpoint, and records termination diagnostics including whether the
 *   candidate server itself was still reachable.
 */
export async function reconcileSoakOwnership({
  reportPath,
  leasePath = defaultLeasePathForReport(reportPath),
  lockPath = defaultLockPathForReport(reportPath),
  expectedRunId,
  now = new Date(),
  probeCandidateServer,
} = {}, deps = {}) {
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();

  // First check under kernel flock whether reconciliation is needed without
  // holding the lock across network I/O.
  const preCheck = await withSoakLock(lockPath, () => {
    const leaseRead = readJsonSafe(leasePath);
    const reportRead = readJsonSafe(reportPath);
    if (!leaseRead.exists && !reportRead.exists) {
      return { done: true, result: { reconciled: false, alive: false, status: "missing", reason: "no_lease_or_report" } };
    }
    const lease = leaseRead.valid ? leaseRead.value : undefined;
    const report = reportRead.valid ? reportRead.value : undefined;
    // K-REV-056: bind ExecStopPost reconciliation strictly to the originating runId.
    if (expectedRunId && lease?.runId && lease.runId !== expectedRunId) {
      return {
        done: true,
        result: {
          reconciled: false,
          alive: inspectOwnerLiveness(lease, deps).alive,
          status: report?.status ?? lease.status,
          reason: "run_id_mismatch",
          leaseRunId: lease.runId,
          expectedRunId,
        },
      };
    }
    const terminalStatuses = new Set(["passed", "failed", "interrupted", "terminated_abnormally"]);
    if (report && terminalStatuses.has(report.status)) {
      if (lease && lease.status === "running") {
        atomicWriteJson(leasePath, { ...lease, status: report.status, reconciledAt: nowIso });
      }
      return { done: true, result: { reconciled: false, alive: false, status: report.status, reason: "already_terminal" } };
    }
    const liveness = inspectOwnerLiveness(lease, deps);
    if (liveness.alive) {
      return {
        done: true,
        result: {
          reconciled: false,
          alive: true,
          status: report?.status ?? "running",
          reason: "owner_alive",
          runId: lease.runId,
          lastHeartbeatAt: lease.lastHeartbeatAt,
          lastCompletedIteration: lease.lastCompletedIteration,
        },
      };
    }
    return { done: false, targetUrl: report?.targetUrl ?? lease?.targetUrl };
  }, { lockProvider: deps.lockProvider, platform: deps.platform, deps });

  if (preCheck.done) return preCheck.result;

  // Probe candidate server outside the filesystem lock.
  let candidateServerAlive = null;
  const targetUrl = preCheck.targetUrl;
  if (typeof probeCandidateServer === "function") {
    try {
      candidateServerAlive = Boolean(await probeCandidateServer(targetUrl));
    } catch {
      candidateServerAlive = false;
    }
  } else if (targetUrl && deps.probeDefault !== false) {
    try {
      const response = await fetch(`${targetUrl.replace(/\/$/, "")}/core-readyz`, {
        signal: AbortSignal.timeout(3_000),
      });
      candidateServerAlive = response.ok;
    } catch {
      candidateServerAlive = false;
    }
  }

  // Re-verify under kernel flock before committing terminal reconciliation.
  return await withSoakLock(lockPath, () => {
    const leaseRead = readJsonSafe(leasePath);
    const reportRead = readJsonSafe(reportPath);
    const lease = leaseRead.valid ? leaseRead.value : undefined;
    const report = reportRead.valid ? reportRead.value : undefined;
    if (expectedRunId && lease?.runId && lease.runId !== expectedRunId) {
      return {
        reconciled: false,
        alive: inspectOwnerLiveness(lease, deps).alive,
        status: report?.status ?? lease.status,
        reason: "run_id_mismatch",
        leaseRunId: lease.runId,
        expectedRunId,
      };
    }
    const terminalStatuses = new Set(["passed", "failed", "interrupted", "terminated_abnormally"]);
    if (report && terminalStatuses.has(report.status)) {
      return { reconciled: false, alive: false, status: report.status, reason: "already_terminal" };
    }
    const liveness = inspectOwnerLiveness(lease, deps);
    if (liveness.alive) {
      return {
        reconciled: false,
        alive: true,
        status: report?.status ?? "running",
        reason: "owner_alive",
        runId: lease.runId,
        lastHeartbeatAt: lease.lastHeartbeatAt,
        lastCompletedIteration: lease.lastCompletedIteration,
      };
    }

    const receiptCorrupted = reportRead.exists && !reportRead.valid;
    const terminationReason = receiptCorrupted ? "receipt_write_interrupted" : liveness.reason;
    const terminationDiagnostics = {
      reason: terminationReason,
      livenessReason: liveness.reason,
      detectedAt: nowIso,
      bootIdChanged: liveness.bootIdChanged,
      pidReused: liveness.pidReused,
      receiptCorrupted,
      ...(reportRead.error ? { receiptParseError: reportRead.error } : {}),
      lastHeartbeatAt: lease?.lastHeartbeatAt ?? report?.ownership?.lastHeartbeatAt ?? null,
      lastCompletedIteration: lease?.lastCompletedIteration ?? report?.iterations ?? 0,
      ownerPid: lease?.pid ?? null,
      ownerProcessStartToken: lease?.processStartToken ?? null,
      ownerBootId: lease?.bootId ?? null,
      supervisorOwnership: lease?.supervisorOwnership ?? null,
      candidateServerAlive,
      failureDomain: candidateServerAlive === true
        ? "workload_interrupted_candidate_alive"
        : candidateServerAlive === false
          ? "workload_interrupted_candidate_unreachable"
          : "workload_interrupted_candidate_unknown",
    };

    const reconciledReport = report
      ? {
        ...report,
        status: "terminated_abnormally",
        finishedAt: nowIso,
        soakAdmission: {
          ...(report.soakAdmission ?? {}),
          releaseIneligible: true,
          ineligibleReason: `workload terminated abnormally (${terminationReason})`,
        },
        terminationDiagnostics,
        reconciledByControllerAt: nowIso,
      }
      : {
        kind: "kontrol-beta-wall-clock-soak",
        status: "terminated_abnormally",
        startedAt: lease?.startedAt ?? nowIso,
        finishedAt: nowIso,
        expectedBuildId: lease?.candidateBuildId,
        targetUrl: lease?.targetUrl,
        deploymentSubject: lease?.deploymentSubject,
        iterations: lease?.lastCompletedIteration ?? 0,
        soakAdmission: {
          admitted: false,
          mode: "interrupted",
          releaseIneligible: true,
          ineligibleReason: `workload terminated abnormally (${terminationReason})`,
        },
        ownership: lease,
        assertions: {},
        terminationDiagnostics,
        reconciledByControllerAt: nowIso,
      };

    atomicWriteJson(reportPath, reconciledReport);
    if (lease) {
      atomicWriteJson(leasePath, {
        ...lease,
        status: "terminated_abnormally",
        reconciledAt: nowIso,
        terminationDiagnostics,
      });
    }

    return {
      reconciled: true,
      alive: false,
      status: "terminated_abnormally",
      reason: terminationReason,
      terminationDiagnostics,
    };
  }, { lockProvider: deps.lockProvider, platform: deps.platform, deps });
}
