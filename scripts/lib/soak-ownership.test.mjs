#!/usr/bin/env node
// K-REV-040 regression tests: durable soak ownership and abnormal-termination
// reconciliation. Covers SIGKILL, supervisor termination, host reboot, PID
// reuse, receipt-write interruption, controller restart (idempotency), and
// distinguishing workload interruption from candidate-server failure.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  StaleSoakOwnerError,
  acquireSoakOwnership,
  atomicWriteJson,
  createPortableExclusiveLockProvider,
  createSoakOwnerLease,
  defaultLeasePathForReport,
  defaultLockPathForReport,
  getHostBootId,
  getProcessStartToken,
  inspectOwnerLiveness,
  reconcileSoakOwnership,
  resolveDefaultSoakLockProvider,
  withSoakLock,
  writeOwnedSoakCheckpoint,
} from "./soak-ownership.mjs";

const tmp = mkdtempSync(join(tmpdir(), "kontrol-soak-ownership-"));

try {
  // 1. Real child process killed with SIGKILL -> reconciled to terminated_abnormally.
  {
    const reportPath = join(tmp, "sigkill-soak.json");
    const leasePath = defaultLeasePathForReport(reportPath);
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 80));
    const lease = createSoakOwnerLease({
      pid: child.pid,
      candidateBuildId: "cand-1",
      targetUrl: "http://127.0.0.1:18703",
      deploymentSubject: { serviceName: "kontrol-soak-1.service", stateDirectory: "/tmp/s1" },
      requestedDeadlineAt: new Date(Date.now() + 3600_000).toISOString(),
      reportPath,
    });
    lease.lastCompletedIteration = 42;
    atomicWriteJson(leasePath, lease);
    atomicWriteJson(reportPath, {
      kind: "kontrol-beta-wall-clock-soak",
      status: "running",
      iterations: 42,
      successes: 42,
      failures: 0,
      expectedBuildId: "cand-1",
      targetUrl: "http://127.0.0.1:18703",
      soakAdmission: { admitted: true, mode: "release", releaseIneligible: false },
      assertions: {},
    });

    // While child is alive, reconciliation must NOT touch the running report.
    const liveCheck = await reconcileSoakOwnership(
      { reportPath, leasePath, probeCandidateServer: async () => true },
    );
    assert.equal(liveCheck.alive, true, "live child must be detected as alive");
    assert.equal(liveCheck.reconciled, false, "live workload must not be reconciled");

    // SIGKILL the child (no JS signal handler can run).
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));

    const rec = await reconcileSoakOwnership(
      { reportPath, leasePath, probeCandidateServer: async () => true },
    );
    assert.equal(rec.reconciled, true, "SIGKILLed child must be reconciled");
    assert.equal(rec.status, "terminated_abnormally");
    assert.equal(rec.reason, "owner_process_dead");
    assert.equal(rec.terminationDiagnostics.candidateServerAlive, true);
    assert.equal(rec.terminationDiagnostics.failureDomain, "workload_interrupted_candidate_alive");
    assert.equal(rec.terminationDiagnostics.lastCompletedIteration, 42);

    const updated = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(updated.status, "terminated_abnormally");
    assert.equal(updated.iterations, 42, "last completed checkpoint must be preserved");
    assert.equal(updated.soakAdmission.releaseIneligible, true, "reconciled soak must be permanently release-ineligible");

    // Controller restart / idempotency: second reconcile must not overwrite terminal receipt.
    const second = await reconcileSoakOwnership(
      { reportPath, leasePath, probeCandidateServer: async () => false },
    );
    assert.equal(second.reconciled, false, "controller restart must not rewrite terminal receipt");
    assert.equal(second.reason, "already_terminal");
    console.log("soak-ownership.test: SIGKILL + candidate-alive distinction + idempotent restart — ok");
  }

  // 2. Host reboot: bootId changed -> detected as dead even if PID exists.
  {
    const reportPath = join(tmp, "reboot-soak.json");
    const leasePath = defaultLeasePathForReport(reportPath);
    const lease = createSoakOwnerLease(
      { pid: process.pid, candidateBuildId: "cand-2", reportPath },
      { currentBootId: "boot-old-uuid" },
    );
    atomicWriteJson(leasePath, lease);
    atomicWriteJson(reportPath, { status: "running", iterations: 10, assertions: {} });

    const rec = await reconcileSoakOwnership(
      { reportPath, leasePath, probeCandidateServer: async () => false },
      { currentBootId: "boot-new-uuid" },
    );
    assert.equal(rec.reconciled, true);
    assert.equal(rec.reason, "host_rebooted");
    assert.equal(rec.terminationDiagnostics.bootIdChanged, true);
    assert.equal(rec.terminationDiagnostics.failureDomain, "workload_interrupted_candidate_unreachable");
    console.log("soak-ownership.test: host reboot detection — ok");
  }

  // 3. PID reuse: PID is alive (process.pid), bootId matches, but start token differs.
  {
    const reportPath = join(tmp, "pid-reuse-soak.json");
    const leasePath = defaultLeasePathForReport(reportPath);
    const lease = createSoakOwnerLease(
      { pid: process.pid, candidateBuildId: "cand-3", reportPath },
      { currentBootId: "same-boot", getProcessStartToken: () => "proc:11111" },
    );
    atomicWriteJson(leasePath, lease);
    atomicWriteJson(reportPath, { status: "running", iterations: 7, assertions: {} });

    const liveness = inspectOwnerLiveness(lease, {
      currentBootId: "same-boot",
      getProcessStartToken: () => "proc:99999",
    });
    assert.equal(liveness.alive, false, "PID reuse must not be treated as alive");
    assert.equal(liveness.reason, "pid_reused");
    assert.equal(liveness.pidReused, true);

    const rec = await reconcileSoakOwnership(
      { reportPath, leasePath, probeCandidateServer: async () => true },
      { currentBootId: "same-boot", getProcessStartToken: () => "proc:99999" },
    );
    assert.equal(rec.reconciled, true);
    assert.equal(rec.reason, "pid_reused");
    console.log("soak-ownership.test: PID reuse detection — ok");
  }

  // 4. Receipt-write interruption (truncated/corrupt JSON) + dead owner.
  {
    const reportPath = join(tmp, "corrupt-soak.json");
    const leasePath = defaultLeasePathForReport(reportPath);
    const lease = createSoakOwnerLease(
      { pid: 9999999, candidateBuildId: "cand-4", reportPath },
      { currentBootId: "boot-4", getProcessStartToken: () => "proc:555" },
    );
    lease.lastCompletedIteration = 123;
    atomicWriteJson(leasePath, lease);
    writeFileSync(reportPath, "{\"status\":\"running\",\"iterations\":123"); // truncated mid-write!

    const rec = await reconcileSoakOwnership(
      { reportPath, leasePath, probeCandidateServer: async () => true },
      { currentBootId: "boot-4", kill: () => { const e = new Error("ESRCH"); e.code = "ESRCH"; throw e; } },
    );
    assert.equal(rec.reconciled, true);
    assert.equal(rec.reason, "receipt_write_interrupted");
    assert.equal(rec.terminationDiagnostics.receiptCorrupted, true);
    const recovered = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(recovered.status, "terminated_abnormally");
    assert.equal(recovered.iterations, 123, "checkpoint recovered from owner lease");
    assert.equal(recovered.soakAdmission.releaseIneligible, true);
    console.log("soak-ownership.test: receipt-write interruption recovery — ok");
  }

  // 5. K-REV-053 / K-REV-056: OS flock atomic acquisition rejects concurrent
  // live owner, stale-writer checkpoint is fenced, and ExecStopPost runId
  // mismatch refuses to touch a newer run.
  {
    const reportPath = join(tmp, "fenced-soak.json");
    const leasePath = defaultLeasePathForReport(reportPath);
    const lockPath = defaultLockPathForReport(reportPath);
    const lease1 = createSoakOwnerLease({ pid: process.pid, candidateBuildId: "cand-5", reportPath });
    await acquireSoakOwnership({ reportPath, leasePath, lockPath, lease: lease1 });

    // Second live acquisition on the same reportPath must be refused.
    const lease2 = createSoakOwnerLease({ pid: process.pid, candidateBuildId: "cand-5", reportPath });
    await assert.rejects(
      () => acquireSoakOwnership({ reportPath, leasePath, lockPath, lease: lease2 }),
      /REFUSED: live soak run/,
      "concurrent live owner must be refused atomically",
    );

    // Owner 1 can write while lease1 is active.
    await writeOwnedSoakCheckpoint({
      reportPath,
      leasePath,
      lockPath,
      runId: lease1.runId,
      report: { status: "running", iterations: 5 },
      lease: { ...lease1, lastCompletedIteration: 5 },
    });
    assert.equal(JSON.parse(readFileSync(reportPath, "utf8")).iterations, 5);

    // K-REV-056: reconcile with wrong expectedRunId must not touch lease1.
    const wrongRunRec = await reconcileSoakOwnership({
      reportPath,
      leasePath,
      lockPath,
      expectedRunId: "some-older-run-id",
      probeCandidateServer: async () => true,
    });
    assert.equal(wrongRunRec.reconciled, false);
    assert.equal(wrongRunRec.reason, "run_id_mismatch");

    // Simulate controller reconciling lease1 to terminal state.
    atomicWriteJson(leasePath, { ...lease1, status: "terminated_abnormally" });
    atomicWriteJson(reportPath, { status: "terminated_abnormally", iterations: 5 });

    // Stale writer from run1 must be fenced and must NOT overwrite terminal report.
    await assert.rejects(
      () => writeOwnedSoakCheckpoint({
        reportPath,
        leasePath,
        lockPath,
        runId: lease1.runId,
        report: { status: "running", iterations: 6 },
        lease: { ...lease1, lastCompletedIteration: 6 },
      }),
      StaleSoakOwnerError,
      "stale writer must be fenced after terminal reconciliation",
    );
    assert.equal(JSON.parse(readFileSync(reportPath, "utf8")).status, "terminated_abnormally");

    // Stale writer from wrong runId must also be fenced.
    atomicWriteJson(leasePath, { ...lease2, status: "running" });
    await assert.rejects(
      () => writeOwnedSoakCheckpoint({
        reportPath,
        leasePath,
        lockPath,
        runId: lease1.runId,
        report: { status: "running", iterations: 7 },
        lease: lease1,
      }),
      StaleSoakOwnerError,
      "superseded runId must be fenced from writing",
    );

    console.log("soak-ownership.test: kernel flock acquisition + stale-writer fencing + runId binding — ok");
  }

  // 6. K-REV-056: real concurrent subprocess contention on kernel flock.
  // Spawn 4 concurrent child processes racing to acquire the same reportPath:
  // exactly 1 must win and hold the lease, and 3 must be refused cleanly.
  {
    const reportPath = join(tmp, "concurrent-race-soak.json");
    const moduleUrl = new URL("./soak-ownership.mjs", import.meta.url).href;
    const workerCode = `
      import { acquireSoakOwnership, createSoakOwnerLease, defaultLeasePathForReport } from ${JSON.stringify(moduleUrl)};
      const reportPath = process.argv[1];
      const lease = createSoakOwnerLease({ pid: process.pid, candidateBuildId: "cand-race", reportPath });
      try {
        await acquireSoakOwnership({ reportPath, leasePath: defaultLeasePathForReport(reportPath), lease });
        console.log("WON:" + process.pid);
        await new Promise((r) => setTimeout(r, 400));
      } catch (e) {
        console.log("REFUSED:" + process.pid);
        process.exit(2);
      }
    `;
    const children = Array.from({ length: 4 }, () => spawn(process.execPath, ["--input-type=module", "-e", workerCode, reportPath], {
      stdio: ["ignore", "pipe", "pipe"],
    }));
    const results = await Promise.all(children.map((c) => new Promise((resolvePromise) => {
      let out = "";
      c.stdout.on("data", (d) => { out += d.toString(); });
      c.once("exit", (code) => resolvePromise({ code, out: out.trim() }));
    })));
    const winners = results.filter((r) => r.code === 0 && r.out.startsWith("WON:"));
    const refused = results.filter((r) => r.code === 2 && r.out.startsWith("REFUSED:"));
    assert.equal(winners.length, 1, `expected exactly 1 concurrent winner, got ${JSON.stringify(results)}`);
    assert.equal(refused.length, 3, `expected 3 concurrent refusals, got ${JSON.stringify(results)}`);
    console.log("soak-ownership.test: 4-way concurrent subprocess flock contention (K-REV-056) — ok");
  }

  // 7. CI-1: Platform lock-provider boundary + portable exclusive lock + non-Linux liveness.
  {
    // Linux MUST resolve to genuine kernel flock; non-Linux resolves to portable exclusive lock.
    assert.equal(resolveDefaultSoakLockProvider({ platform: "linux" }).kind, "linux-kernel-flock");
    assert.equal(resolveDefaultSoakLockProvider({ platform: "darwin" }).kind, "portable-exclusive-file");
    assert.equal(resolveDefaultSoakLockProvider({ platform: "win32" }).kind, "portable-exclusive-file");

    // Non-Linux boot ID and process start token must not falsely treat a live process as reused.
    const darwinBoot = getHostBootId(() => { throw new Error("no /proc on darwin"); }, "darwin");
    assert.match(darwinBoot, /^non-linux:/);
    const darwinToken = getProcessStartToken(process.pid, () => { throw new Error("no /proc"); }, "darwin");
    assert.equal(darwinToken, `non-linux-pid:${process.pid}`);
    const darwinLease = createSoakOwnerLease(
      { pid: process.pid, candidateBuildId: "cand-darwin", reportPath: join(tmp, "darwin-soak.json") },
      { platform: "darwin", readFile: () => { throw new Error("no /proc"); } },
    );
    const darwinLiveness = inspectOwnerLiveness(darwinLease, {
      platform: "darwin",
      readFile: () => { throw new Error("no /proc"); },
    });
    assert.equal(darwinLiveness.alive, true, "live non-Linux process must be detected as alive");
    assert.equal(darwinLiveness.pidReused, false);

    // Portable exclusive lock: stale-owner recovery + bounded contention timeout.
    const portable = createPortableExclusiveLockProvider({ platform: "darwin" });
    const lockPath = join(tmp, "portable.owner.lock");
    writeFileSync(lockPath, JSON.stringify({
      lockId: "dead-lock-id",
      pid: 9999999,
      processStartToken: "non-linux-pid:9999999",
      bootId: darwinBoot,
      acquiredAt: new Date(Date.now() - 60_000).toISOString(),
    }));
    let reclaimedRan = false;
    await withSoakLock(lockPath, () => {
      reclaimedRan = true;
    }, {
      timeoutSeconds: 2,
      lockProvider: portable,
      deps: {
        platform: "darwin",
        kill: (pid) => {
          if (pid === 9999999) {
            const err = new Error("ESRCH");
            err.code = "ESRCH";
            throw err;
          }
          return true;
        },
      },
    });
    assert.equal(reclaimedRan, true, "portable lock must reclaim a stale dead-owner lock");

    // Bounded contention: while held by a live owner, a second waiter with tiny timeout rejects.
    await withSoakLock(lockPath, async () => {
      await assert.rejects(
        () => withSoakLock(lockPath, () => {}, {
          timeoutSeconds: 0.15,
          lockProvider: portable,
          deps: { platform: "darwin" },
        }),
        /timed out acquiring/,
        "portable lock must enforce exclusive acquisition and bounded contention",
      );
    }, { timeoutSeconds: 2, lockProvider: portable, deps: { platform: "darwin" } });

    // Full ownership acquisition + checkpoint fencing using portable provider.
    const pReport = join(tmp, "portable-fenced.json");
    const pLeasePath = defaultLeasePathForReport(pReport);
    const pLockPath = defaultLockPathForReport(pReport);
    const pDeps = { platform: "darwin", lockProvider: portable };
    const pLease = createSoakOwnerLease({ pid: process.pid, candidateBuildId: "cand-p", reportPath: pReport }, pDeps);
    await acquireSoakOwnership({ reportPath: pReport, leasePath: pLeasePath, lockPath: pLockPath, lease: pLease }, pDeps);
    await writeOwnedSoakCheckpoint({
      reportPath: pReport,
      leasePath: pLeasePath,
      lockPath: pLockPath,
      runId: pLease.runId,
      report: { status: "running", iterations: 3 },
      lease: { ...pLease, lastCompletedIteration: 3 },
    }, pDeps);
    assert.equal(JSON.parse(readFileSync(pReport, "utf8")).iterations, 3);
    console.log("soak-ownership.test: platform lock boundary + portable lock + non-Linux liveness — ok");
  }

  console.log("soak-ownership.test.mjs: ALL CHECKS PASSED");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
