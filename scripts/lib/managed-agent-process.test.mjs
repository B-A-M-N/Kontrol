import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  atomicWriteJson,
  cleanupAbandonedStdinFiles,
  prepareOwnedChild,
  processAlive,
  processStartToken,
  readJsonOr,
  reconcileOwnedProcesses,
  terminateProcessGroup,
  writeOwnedStdinFile,
} from "./managed-agent-process.mjs";

const root = await mkdtemp(join(tmpdir(), "kontrol-managed-agent-process-"));
try {
  const statePath = join(root, "state.json");
  await Promise.all(
    Array.from({ length: 24 }, (_, index) => atomicWriteJson(statePath, { writer: index })),
  );
  const state = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(typeof state.writer, "number", "overlapping writes leave valid JSON");
  assert.deepEqual(await readdir(root), ["state.json"], "atomic writes leave no temporary files");

  const ownedPath = join(root, "owned.json");
  await atomicWriteJson(ownedPath, [{ pid: 999_999_999, processStartToken: "proc:never" }]);
  const stale = await reconcileOwnedProcesses(ownedPath, "test");
  assert.equal(stale.terminated, 0, "dead ownership records need no termination");
  assert.deepEqual(await readJsonOr(ownedPath, null), [], "reconciliation clears stale ownership records");

  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    detached: true,
    stdio: "ignore",
  });
  await once(child, "spawn");
  child.unref();
  const pid = child.pid;
  assert.ok(pid && processAlive({ pid, processStartToken: processStartToken(pid) }));
  await atomicWriteJson(ownedPath, [{ pid, processStartToken: processStartToken(pid), remoteRunId: "orphan" }]);
  const reconciled = await reconcileOwnedProcesses(ownedPath, "test");
  assert.equal(reconciled.terminated, 1, "live orphaned children are terminated before readiness");
  assert.equal(processAlive({ pid, processStartToken: processStartToken(pid) }), false, "orphaned child is gone");

  if (process.platform !== "win32") {
    // The detached leader can disappear before reconciliation while a child it
    // spawned remains in the same process group. Reconciliation must inspect and
    // terminate the group, not only the recorded leader PID. Windows has no
    // POSIX process-group signalling, so this assertion applies to Unix hosts.
    const descendantPidPath = join(root, "descendant.pid");
    const parent = spawn(process.execPath, ["-e", `const { spawn } = require("node:child_process"); const child = spawn(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 60000)", ${JSON.stringify(descendantPidPath)}], { stdio: "ignore" }); child.unref();`], {
      detached: true,
      stdio: "ignore",
    });
    await once(parent, "spawn");
    parent.unref();
    const parentPid = parent.pid;
    assert.ok(parentPid, "detached parent must have a PID");
    for (let attempt = 0; attempt < 20; attempt++) {
      try { await access(descendantPidPath); break; } catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
    }
    const descendantPid = Number(await readFile(descendantPidPath, "utf8"));
    assert.ok(descendantPid > 1, "detached descendant must report its PID");
    await atomicWriteJson(ownedPath, [{ pid: parentPid, processGroupId: parentPid, processStartToken: processStartToken(parentPid), remoteRunId: "orphan-with-descendant" }]);
    const groupReconciled = await reconcileOwnedProcesses(ownedPath, "test");
    assert.equal(groupReconciled.terminated, 1, "orphan process groups are terminated even after leader exit");
    assert.equal(processAlive({ pid: descendantPid, processStartToken: processStartToken(descendantPid) }), false, "orphan descendants are gone");
  }

  const launchMarker = join(root, "worker-started");
  const completedGate = await prepareOwnedChild(process.execPath, ["-e", "process.exit(0)"], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  const completedGateExit = once(completedGate.child, "exit");
  await completedGate.start();
  let completedGateCode;
  try {
    [completedGateCode] = await Promise.race([
      completedGateExit,
      new Promise((_, reject) => setTimeout(() => {
        reject(new Error("completed worker launch gate did not exit"));
      }, 2_000).unref()),
    ]);
  } catch (error) {
    await terminateProcessGroup({ pid: completedGate.child.pid, processGroupId: completedGate.child.pid, processStartToken: processStartToken(completedGate.child.pid) }, 1_000);
    throw error;
  }
  assert.equal(completedGateCode, 0, "a naturally completed worker closes its owned launch gate with the worker exit code");

  const launchGate = await prepareOwnedChild(process.execPath, [
    "-e",
    "require('node:fs').writeFileSync(process.argv[1], 'started'); setTimeout(() => {}, 60000)",
    launchMarker,
  ], { cwd: root, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
  const launchOwner = {
    pid: launchGate.child.pid,
    processGroupId: launchGate.child.pid,
    processStartToken: processStartToken(launchGate.child.pid),
    launchState: "prepared",
  };
  await atomicWriteJson(ownedPath, [launchOwner]);
  await assert.rejects(access(launchMarker), { code: "ENOENT" }, "a prepared launch gate cannot execute its worker");
  launchOwner.launchState = "start_requested";
  await atomicWriteJson(ownedPath, [launchOwner]);
  await launchGate.start();
  for (let attempt = 0; attempt < 40; attempt++) {
    try { await access(launchMarker); break; } catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
  }
  assert.equal(await readFile(launchMarker, "utf8"), "started", "worker starts only after the caller opens the durable launch gate");
  const launchedChildExit = once(launchGate.child, "exit");
  await terminateProcessGroup(launchOwner, 1_000);
  await launchedChildExit;

  const abortedMarker = join(root, "worker-must-not-start");
  const abortedGate = await prepareOwnedChild(process.execPath, [
    "-e",
    "require('node:fs').writeFileSync(process.argv[1], 'started')",
    abortedMarker,
  ], { cwd: root, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
  abortedGate.abort();
  await once(abortedGate.child, "exit");
  await assert.rejects(access(abortedMarker), { code: "ENOENT" }, "closing an unopened launch gate must not execute the worker");

  // Secure regular-file stdin transport for Crush (`MaybePrependStdin` requires
  // fd0 to be a regular file or FIFO, never a Node socket):
  const stdinDir = join(root, "stdin-files");
  const stdinOutPath = join(root, "stdin-probe.json");
  const stdinPayload = "KONTROL_REGULAR_FILE_STDIN_PAYLOAD\nline-2";
  const stdinFile = await writeOwnedStdinFile(stdinDir, stdinPayload, "test-stdin.txt");
  const stdinGate = await prepareOwnedChild(process.execPath, [
    "-e",
    "const fs = require('node:fs'); const st = fs.fstatSync(0); const text = fs.readFileSync(0, 'utf8'); fs.writeFileSync(process.argv[1], JSON.stringify({ isFile: st.isFile(), isFIFO: st.isFIFO(), isSocket: st.isSocket(), text }));",
    stdinOutPath,
  ], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    stdinFilePath: stdinFile,
  });
  const stdinExit = once(stdinGate.child, "exit");
  await stdinGate.start();
  await stdinExit;
  const stdinReport = JSON.parse(await readFile(stdinOutPath, "utf8"));
  assert.equal(stdinReport.isFile, true, "worker fd0 must be a regular file so Crush MaybePrependStdin reads it");
  assert.equal(stdinReport.isSocket, false, "worker fd0 must NOT be a Unix socket");
  assert.equal(stdinReport.text, stdinPayload, "worker receives exact task bytes from regular-file stdin");
  await assert.rejects(access(stdinFile), { code: "ENOENT" }, "wrapper unlinks the temporary stdin file immediately after worker spawn");

  // Abandoned stdin files from crashed dispatches are cleaned up during reconcileOwnedProcesses:
  const abandonedFile = await writeOwnedStdinFile(stdinDir, "abandoned-secret-task", "abandoned.txt");
  await reconcileOwnedProcesses(ownedPath, "test", { stdinDir });
  await assert.rejects(access(abandonedFile), { code: "ENOENT" }, "reconcileOwnedProcesses removes abandoned stdin files");
  assert.equal(await cleanupAbandonedStdinFiles(stdinDir), 0);
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log("managed-agent-process.test.mjs: all assertions passed");
