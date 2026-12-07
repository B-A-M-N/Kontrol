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
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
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

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // bounded short spin for lock contention (<20ms)
  }
}

/**
 * K-REV-053: atomic O_CREAT|O_EXCL exclusive lock serializing soak lease
 * acquisition, checkpoint writes, and controller reconciliation.
 */
export function withSoakLock(lockPath, fn, { maxWaitMs = 5_000, deps = {} } = {}) {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + maxWaitMs;
  let fd;
  while (true) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      const holder = {
        pid: process.pid,
        processStartToken: getProcessStartToken(process.pid, deps.readFile),
        bootId: deps.currentBootId ?? getHostBootId(deps.readFile),
        acquiredAt: new Date().toISOString(),
      };
      writeFileSync(fd, `${JSON.stringify(holder)}\n`);
      closeSync(fd);
      fd = undefined;
      break;
    } catch (error) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
        fd = undefined;
      }
      if (error?.code !== "EEXIST") throw error;
      // Check if existing lock holder is dead; if so, reap stale lock atomically.
      const existing = readJsonSafe(lockPath);
      if (existing.valid && !inspectOwnerLiveness(existing.value, deps).alive) {
        try { unlinkSync(lockPath); } catch { /* raced with another reaper */ }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for exclusive soak ownership lock at ${lockPath}`);
      }
      sleepSync(15);
    }
  }
  try {
    return fn();
  } finally {
    try { unlinkSync(lockPath); } catch { /* ignore */ }
  }
}

/**
 * K-REV-053: atomically acquire soak ownership under the exclusive lock.
 * Eliminates TOCTOU races between concurrent soak launches.
 */
export function acquireSoakOwnership({
  reportPath,
  leasePath = defaultLeasePathForReport(reportPath),
  lockPath = defaultLockPathForReport(reportPath),
  lease,
} = {}, deps = {}) {
  return withSoakLock(lockPath, () => {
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
  }, { deps });
}

/**
 * K-REV-053: fenced checkpoint writer. Verifies under the exclusive lock that
 * `runId` is still the active running owner of `leasePath` before writing
 * `reportPath` or `leasePath`. A stale, reconciled, or superseded writer is
 * fenced with `StaleSoakOwnerError` and cannot clobber newer or terminal state.
 */
export function writeOwnedSoakCheckpoint({
  reportPath,
  leasePath = defaultLeasePathForReport(reportPath),
  lockPath = defaultLockPathForReport(reportPath),
  runId,
  report,
  lease,
} = {}, deps = {}) {
  return withSoakLock(lockPath, () => {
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
  }, { deps });
}

export function getHostBootId(readFile = readFileSync) {
  try {
    return readFile("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "unknown-boot";
  }
}

export function getProcessStartToken(pid, readFile = readFileSync) {
  if (!Number.isInteger(pid) || pid < 2) return null;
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
 * start token so host reboots and PID reuse never spoof liveness.
 */
export function inspectOwnerLiveness(lease, deps = {}) {
  const readFile = deps.readFile ?? readFileSync;
  const killFn = deps.kill ?? process.kill;
  const currentBootId = deps.currentBootId ?? getHostBootId(readFile);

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
    : getProcessStartToken(lease.pid, readFile);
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
  const bootId = deps.currentBootId ?? getHostBootId(readFile);
  const processStartToken = deps.getProcessStartToken
    ? deps.getProcessStartToken(pid)
    : getProcessStartToken(pid, readFile);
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
  now = new Date(),
  probeCandidateServer,
} = {}, deps = {}) {
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();

  // First check under the lock whether reconciliation is needed and gather the
  // targetUrl without holding the lock across network I/O.
  const preCheck = withSoakLock(lockPath, () => {
    const leaseRead = readJsonSafe(leasePath);
    const reportRead = readJsonSafe(reportPath);
    if (!leaseRead.exists && !reportRead.exists) {
      return { done: true, result: { reconciled: false, alive: false, status: "missing", reason: "no_lease_or_report" } };
    }
    const lease = leaseRead.valid ? leaseRead.value : undefined;
    const report = reportRead.valid ? reportRead.value : undefined;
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
  }, { deps });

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

  // Re-verify under the exclusive lock before committing terminal reconciliation
  // so we can never race with a concurrent fresh acquisition or heartbeat.
  return withSoakLock(lockPath, () => {
    const leaseRead = readJsonSafe(leasePath);
    const reportRead = readJsonSafe(reportPath);
    const lease = leaseRead.valid ? leaseRead.value : undefined;
    const report = reportRead.valid ? reportRead.value : undefined;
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
  }, { deps });
}
