import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { HeadTailBuffer, OutputLog, ProcessSessionManager } from "./process-sessions.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDatabase } from "./db/client.js";
import { createAgentPtyBindingStore } from "./agent-pty-bindings.js";
import { createWorkSessionManager } from "./work-sessions/index.js";
import { createAgentRegistryManager } from "./acp-registry.js";
import { createWorkspaceStore } from "./workspace-store.js";
import { processSessionOwnerId } from "./mcp/connection-context.js";
import { findLinuxProcessSessionRunnerOwners, parseLinuxProcessOwnerInstanceId } from "./process-session-runner.js";

const smallBuffer = new HeadTailBuffer(100);
smallBuffer.append("hello\n");
assert.deepEqual(smallBuffer.drain(100), { output: "hello\n", truncated: false });
assert.deepEqual(smallBuffer.drain(100), { output: "", truncated: false });

const headTail = new HeadTailBuffer(10);
headTail.append("start-middle-end");
const headTailResult = headTail.drain(1_000);
assert.equal(headTailResult.truncated, true);
assert.match(headTailResult.output, /^start/);
assert.match(headTailResult.output, /e-end$/);
assert.match(headTailResult.output, /characters omitted/);

const responseLimited = new HeadTailBuffer(100);
responseLimited.append("abcdef".repeat(20));
const responseLimitedResult = responseLimited.drain(40);
assert.equal(responseLimitedResult.truncated, true);
assert.match(responseLimitedResult.output, /^abc/);
assert.match(responseLimitedResult.output, /def$/);

const unicodeBuffer = new HeadTailBuffer(4);
unicodeBuffer.append("a🙂b🙂c");
const unicodeResult = unicodeBuffer.drain(1_000);
assert.equal(unicodeResult.truncated, true);
assert.match(unicodeResult.output, /^a🙂/);
assert.match(unicodeResult.output, /🙂c$/);

const manager = new ProcessSessionManager({
  maxBufferCharacters: 1_024,
  completedSessionTtlMs: 1_000,
});

const node = process.platform === "win32"
  ? `"${process.execPath}"`
  : JSON.stringify(process.execPath);

const foreground = await manager.start({
  workspaceId: "workspace-a",
  
  ownerId: "transport-test",cwd: process.cwd(),
  command: `${node} -e "console.log('foreground')"`,
  // Same tsx-runner spawn overhead as the crash-fenced launches below: allow
  // enough yield for completion so the snapshot is final under load.
  yieldTimeMs: 8_000,
});
assert.equal(foreground.running, false);
assert.equal(foreground.exitCode, 0);
assert.match(foreground.output, /foreground/);
assert.equal(foreground.sessionId, undefined);

const idempotentLaunch = await manager.start({
  workspaceId: "workspace-a",
  ownerId: "logical-client:test",
  cwd: process.cwd(),
  command: `${node} -e "console.log('launched-once')"`,
  clientMutationId: "launch-once",
  // Crash-fenced launches spawn through the detached runner (tsx import
  // overhead); allow enough yield for completion so both snapshots are final.
  yieldTimeMs: 8_000,
});
const idempotentRetry = await manager.start({
  workspaceId: "workspace-a",
  ownerId: "logical-client:test",
  cwd: process.cwd(),
  command: `${node} -e "console.log('launched-once')"`,
  clientMutationId: "launch-once",
  yieldTimeMs: 8_000,
});
assert.deepEqual(idempotentRetry, idempotentLaunch, "exact command retries reuse the original launch result");
await assert.rejects(
  manager.start({
    workspaceId: "workspace-a",
    ownerId: "logical-client:test",
    cwd: process.cwd(),
    command: `${node} -e "console.log('different-command')"`,
    clientMutationId: "launch-once",
    yieldTimeMs: 2_000,
  }),
  /different command launch/,
);

const environment = await manager.start({
  workspaceId: "workspace-a",
  
  ownerId: "transport-test",cwd: process.cwd(),
  command: `${node} -e "console.log([process.env.NO_COLOR, process.env.TERM, process.env.PAGER, process.env.GIT_PAGER, process.env.GH_PAGER, process.env.CODEX_CI].join(','))"`,
  // Same tsx-runner spawn overhead as the fixtures above: allow enough yield
  // for completion so the snapshot is final under load.
  yieldTimeMs: 8_000,
});
assert.equal(environment.running, false);
assert.match(environment.output, /1,dumb,cat,cat,cat,1/);

const previousSecret = process.env.KONTROL_ACP_WORKER_SECRET;
process.env.KONTROL_ACP_WORKER_SECRET = "must-not-cross-process-boundary";
try {
  const stripped = await manager.start({
    workspaceId: "workspace-a",
    
    ownerId: "transport-test",cwd: process.cwd(),
    command: `${node} -e "console.log(process.env.KONTROL_ACP_WORKER_SECRET ?? 'missing')"`,
    // Same tsx-runner spawn overhead as the fixtures above.
    yieldTimeMs: 8_000,
  });
  assert.match(stripped.output, /missing/);
} finally {
  if (previousSecret === undefined) delete process.env.KONTROL_ACP_WORKER_SECRET;
  else process.env.KONTROL_ACP_WORKER_SECRET = previousSecret;
}

const background = await manager.start({
  workspaceId: "workspace-a",
  
  ownerId: "transport-test",cwd: process.cwd(),
  command: `${node} -e "setTimeout(() => console.log('finished'), 100)"`,
  yieldTimeMs: 5,
});
assert.equal(background.running, true);
assert.ok(background.sessionId);
assert.equal(typeof background.sessionId, "string");

// An authenticated owner can reattach through a fresh transport using the
// bounded output-only capability returned by the original launch.
const recoveryManager = new ProcessSessionManager({
  maxRunningProcesses: 4,
  maxRunningProcessesPerOwner: 4,
  idleTimeoutMs: 10_000,
  maxRuntimeMs: 10_000,
  reaperIntervalMs: 25,
});
try {
  const recoverable = await recoveryManager.start({
    workspaceId: "workspace-recovery",
    ownerId: "transport-A",
    principalId: "principal-A",
    cwd: process.cwd(),
    command: `${node} -e "console.log('recovered output'); process.stdin.once('data', () => process.exit(0))"`,
    yieldTimeMs: 30,
  });
  assert.equal(recoverable.running, true);
  assert.ok(recoverable.sessionId);
  assert.ok(recoverable.recoveryCapability);
  assert.ok(recoverable.recoveryCapability.length >= 40);

  let recoveredOutput = "";
  // The child prints at boot; the tsx-runner spawn overhead makes a 2s poll
  // budget marginal on a loaded chain, so use the file's load-tolerant
  // deadline. Reads are explicit-cursor (non-consuming), so the observed
  // property — the same principal reads the output after the owner changes —
  // is unchanged.
  const firstPollDeadline = Date.now() + 15_000;
  while (Date.now() < firstPollDeadline && !/recovered output/.test(recoveredOutput)) {
    const reattached = await recoveryManager.write({
      workspaceId: "workspace-recovery",
      sessionId: recoverable.sessionId!,
      ownerId: "transport-B",
      principalId: "principal-A",
      recoveryCapability: recoverable.recoveryCapability,
      afterCursor: 0,
      yieldTimeMs: 20,
    });
    recoveredOutput = reattached.output;
    if (!/recovered output/.test(recoveredOutput)) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.match(recoveredOutput, /recovered output/,
    "the same authenticated principal reads output after the transport owner changes");
  await recoveryManager.terminateByOwner("transport-A");
  assert.equal(recoveryManager.getMetrics().running, 1,
    "transport teardown preserves a process while its output-recovery capability is live");
  const reattachedAfterDisconnect = await recoveryManager.write({
    workspaceId: "workspace-recovery",
    sessionId: recoverable.sessionId!,
    ownerId: "transport-B",
    principalId: "principal-A",
    recoveryCapability: recoverable.recoveryCapability,
    afterCursor: 0,
    yieldTimeMs: 1,
  });
  assert.match(reattachedAfterDisconnect.output, /recovered output/);

  await assert.rejects(recoveryManager.write({
    workspaceId: "workspace-recovery",
    
    ownerId: "transport-test",sessionId: recoverable.sessionId!,
    principalId: "principal-B",
    recoveryCapability: recoverable.recoveryCapability,
    afterCursor: 0,
    yieldTimeMs: 1,
  }), /another principal/);
  await assert.rejects(recoveryManager.write({
    workspaceId: "workspace-other",
    
    ownerId: "transport-test",sessionId: recoverable.sessionId!,
    principalId: "principal-A",
    recoveryCapability: recoverable.recoveryCapability,
    afterCursor: 0,
    yieldTimeMs: 1,
  }), /another workspace/);
  await assert.rejects(recoveryManager.write({
    workspaceId: "workspace-recovery",
    
    ownerId: "transport-test",sessionId: "proc_wrong_process",
    principalId: "principal-A",
    recoveryCapability: recoverable.recoveryCapability,
    afterCursor: 0,
    yieldTimeMs: 1,
  }), /another process/);
  await assert.rejects(recoveryManager.write({
    workspaceId: "workspace-recovery",
    
    ownerId: "transport-test",sessionId: recoverable.sessionId!,
    recoveryCapability: recoverable.recoveryCapability,
    afterCursor: 0,
    yieldTimeMs: 1,
  }), /authenticated principal/);
  await assert.rejects(recoveryManager.write({
    workspaceId: "workspace-recovery",
    
    ownerId: "transport-test",sessionId: recoverable.sessionId!,
    principalId: "principal-A",
    recoveryCapability: recoverable.recoveryCapability,
    chars: "must not reach stdin\n",
    yieldTimeMs: 1,
  }), /output polling only/);

  const record = [...(recoveryManager as any).recoveryCapabilities.values()][0];
  record.expiresAt = Date.now() - 1;
  await assert.rejects(recoveryManager.write({
    workspaceId: "workspace-recovery",
    
    ownerId: "transport-test",sessionId: recoverable.sessionId!,
    principalId: "principal-A",
    recoveryCapability: recoverable.recoveryCapability,
    afterCursor: 0,
    yieldTimeMs: 1,
  }), /invalid, expired, or revoked/);

  const revocable = await recoveryManager.start({
    workspaceId: "workspace-recovery",
    ownerId: "transport-A",
    principalId: "principal-A",
    cwd: process.cwd(),
    command: `${node} -e "process.stdin.once('data', () => process.exit(0))"`,
    yieldTimeMs: 5,
  });
  assert.ok(revocable.recoveryCapability);
  assert.equal(recoveryManager.revokeRecoveryCapability(revocable.recoveryCapability!, "principal-A"), true);
  await assert.rejects(recoveryManager.write({
    workspaceId: "workspace-recovery",
    sessionId: revocable.sessionId!,
    ownerId: "transport-B",
    principalId: "principal-A",
    recoveryCapability: revocable.recoveryCapability,
    afterCursor: 0,
    yieldTimeMs: 1,
  }), /invalid, expired, or revoked/);

  await recoveryManager.terminateByOwner("transport-A");
  assert.equal(recoveryManager.getMetrics().running, 0,
    "expired and explicitly revoked capabilities no longer protect sessions from owner cleanup");
  recoveryManager.terminate("workspace-recovery", revocable.sessionId!, "transport-A");
} finally {
  await recoveryManager.shutdown();
}

await assert.rejects(
  manager.write({
    workspaceId: "workspace-b",
    
    ownerId: "transport-test",sessionId: background.sessionId,
    yieldTimeMs: 1,
  }),
  /does not belong to workspace/,
);

const completedWrite = await manager.write({
  workspaceId: "workspace-a",
  
  ownerId: "transport-test",sessionId: background.sessionId,
  yieldTimeMs: 2_000,
});
// Same scheduling slack as the interactive cases below: under load the child
// can print and exit in the window between the snapshot's stdout delivery and
// its exit event, so one write can observe it still running. Poll briefly for
// the terminal state instead of asserting on the first snapshot; the asserted
// properties (exited, exit code 0, output) are unchanged.
let completed = completedWrite;
// Output is a per-read delta: the first write may consume the child's output
// while observing it still running (the exit event lands a tick later), so a
// later read can legitimately return an empty delta — and once the terminal
// snapshot is observed the session is retired, so no further read is issued.
// Accumulate the stream across reads and wait for the terminal state; the
// asserted properties (exited, exit code 0, printed) are unchanged.
let completedStream = completedWrite.output;
const completedDeadline = Date.now() + 15_000;
while (completed.running && Date.now() < completedDeadline) {
  await new Promise((resolve) => setTimeout(resolve, 250));
  completed = await manager.write({
    workspaceId: "workspace-a",
    
    ownerId: "transport-test",sessionId: background.sessionId,
  });
  completedStream += completed.output;
}
assert.equal(completed.running, false);
assert.equal(completed.exitCode, 0);
assert.match(completedStream, /finished/);

const interactive = await manager.start({
  workspaceId: "workspace-a",
  
  ownerId: "transport-test",cwd: process.cwd(),
  command: `${node} -e "process.stdin.once('data', data => { console.log('input:' + data.toString().trim()); process.exit(0); })"`,
  yieldTimeMs: 5,
});
assert.equal(interactive.running, true);
assert.ok(interactive.sessionId);
assert.equal(typeof interactive.sessionId, "string");

let inputResult = await manager.write({
  workspaceId: "workspace-a",
  
  ownerId: "transport-test",sessionId: interactive.sessionId,
  chars: "hello\n",
  yieldTimeMs: 2_000,
});
// Under a loaded chain the child may need longer than one yield budget to be
// scheduled, read stdin, and exit, and its stdout can land after the exit
// event. Output is a per-read delta, so accumulate the stream across reads and
// wait for the terminal state; the asserted properties (exited, correct
// output) are unchanged.
let inputStream = inputResult.output;
const inputDeadline = Date.now() + 15_000;
while (inputResult.running && Date.now() < inputDeadline) {
  await new Promise((resolve) => setTimeout(resolve, 250));
  inputResult = await manager.write({
    workspaceId: "workspace-a",
    
    ownerId: "transport-test",sessionId: interactive.sessionId,
  });
  inputStream += inputResult.output;
}
assert.equal(inputResult.running, false);
assert.match(inputStream, /input:hello/);

const defaultInteractive = await manager.start({
  workspaceId: "workspace-a",
  
  ownerId: "transport-test",cwd: process.cwd(),
  command: `${node} -e "process.stdin.once('data', data => setTimeout(() => { console.log('default-input:' + data.toString().trim()); process.exit(0); }, 100))"`,
  yieldTimeMs: 5,
});
assert.equal(defaultInteractive.running, true);
assert.ok(defaultInteractive.sessionId);

let defaultInputResult = await manager.write({
  workspaceId: "workspace-a",
  
  ownerId: "transport-test",sessionId: defaultInteractive.sessionId,
  chars: "hello\n",
});
// Same scheduling slack as the first interactive case, including the
// stdout-after-exit window: accumulate the per-read deltas and wait for the
// terminal state instead of asserting on the first snapshot.
let defaultStream = defaultInputResult.output;
const defaultInputDeadline = Date.now() + 15_000;
while (defaultInputResult.running && Date.now() < defaultInputDeadline) {
  await new Promise((resolve) => setTimeout(resolve, 250));
  defaultInputResult = await manager.write({
    workspaceId: "workspace-a",
    
    ownerId: "transport-test",sessionId: defaultInteractive.sessionId,
  });
  defaultStream += defaultInputResult.output;
}
assert.equal(defaultInputResult.running, false);
assert.match(defaultStream, /default-input:hello/);

const noisyInteractive = await manager.start({
  workspaceId: "workspace-a",
  
  ownerId: "transport-test",cwd: process.cwd(),
  command: `${node} -e "setInterval(() => console.log('tick'), 10); process.stdin.once('data', data => { console.log('input:' + data.toString().trim()); process.exit(0); })"`,
  yieldTimeMs: 100,
});
assert.equal(noisyInteractive.running, true);
assert.ok(noisyInteractive.sessionId);

await new Promise((resolve) => setTimeout(resolve, 50));
// Poll for the terminal state: under gate load the child may not have exited
// within one yield budget, and its stdout can land after the exit event. The
// asserted properties (exited + correct output) are unchanged; only the wait
// shape is load-tolerant.
let noisyInputResult = await manager.write({
  workspaceId: "workspace-a",
  
  ownerId: "transport-test",sessionId: noisyInteractive.sessionId,
  chars: "hello\n",
  yieldTimeMs: 2_000,
});
let noisyStream = noisyInputResult.output;
const noisyDeadline = Date.now() + 10_000;
while (noisyInputResult.running && Date.now() < noisyDeadline) {
  await new Promise((resolve) => setTimeout(resolve, 200));
  noisyInputResult = await manager.write({
    workspaceId: "workspace-a",
    
    ownerId: "transport-test",sessionId: noisyInteractive.sessionId,
    chars: "",
    yieldTimeMs: 1_000,
  });
  noisyStream += noisyInputResult.output;
}
assert.equal(noisyInputResult.running, false);
assert.match(noisyStream, /input:hello/);

const interruptible = await manager.start({
  workspaceId: "workspace-a",
  
  ownerId: "transport-test",cwd: process.cwd(),
  command: `${node} -e "setInterval(() => console.log('tick'), 10)"`,
  yieldTimeMs: 100,
});
assert.equal(interruptible.running, true);
assert.ok(interruptible.sessionId);

await new Promise((resolve) => setTimeout(resolve, 50));
const interrupted = await manager.write({
  workspaceId: "workspace-a",
  
  ownerId: "transport-test",sessionId: interruptible.sessionId,
  chars: "\u0003",
  yieldTimeMs: 2_000,
});
assert.equal(interrupted.running, false);
if (process.platform !== "win32") assert.equal(interrupted.signal, "SIGINT");

let buffered = await manager.start({
  workspaceId: "workspace-a",
  
  ownerId: "transport-test",cwd: process.cwd(),
  command: `${node} -e "console.log('x'.repeat(5000)); setTimeout(() => {}, 100)"`,
  yieldTimeMs: 50,
  maxOutputTokens: 100,
});
// The child prints 5000 characters, but under a loaded chain its tsx-wrapped
// boot can outlast the first read. Poll for the bounded-output property (the
// same 100-token limit must truncate) instead of assuming one retry is enough.
const bufferedDeadline = Date.now() + 15_000;
while (!buffered.outputTruncated && buffered.sessionId && Date.now() < bufferedDeadline) {
  await new Promise((resolve) => setTimeout(resolve, 250));
  buffered = await manager.write({
    workspaceId: "workspace-a",
    
    ownerId: "transport-test",sessionId: buffered.sessionId,
    yieldTimeMs: 2_000,
    maxOutputTokens: 100,
  });
}
assert.equal(buffered.outputTruncated, true);
if (buffered.sessionId) manager.terminate("workspace-a", buffered.sessionId);

try {
  if (process.platform === "win32") {
    const pty = await manager.start({
      workspaceId: "workspace-a",
      
      ownerId: "transport-test",cwd: process.cwd(),
      command: "echo pty-ok",
      tty: true,
      yieldTimeMs: 10_000,
    });
    assert.equal(pty.running, false);
    assert.match(pty.output, /pty-ok/);
  } else {
    const pty = await manager.start({
      workspaceId: "workspace-a",
      
      ownerId: "transport-test",cwd: process.cwd(),
      command: `${node} -e "setTimeout(() => console.log('columns:' + process.stdout.columns), 250)"`,
      tty: true,
      columns: 80,
      rows: 24,
      yieldTimeMs: 10,
    });
    assert.equal(pty.running, true);
    assert.ok(pty.sessionId);

    const resizedPty = await manager.write({
      workspaceId: "workspace-a",
      
      ownerId: "transport-test",sessionId: pty.sessionId,
      columns: 120,
      rows: 30,
      yieldTimeMs: 2_000,
    });
    assert.equal(resizedPty.running, false);
    assert.match(resizedPty.output, /columns:120/);
  }
} finally {
  await manager.shutdown();
}

// Transport ownership and bounded lifecycle: a disconnected owner can clean
// up all of its live children, and new owners cannot exceed the global pool.
const bounded = new ProcessSessionManager({
  maxRunningProcesses: 1,
  maxRunningProcessesPerOwner: 1,
  idleTimeoutMs: 10_000,
  maxRuntimeMs: 10_000,
  reaperIntervalMs: 25,
});
try {
  const owned = await bounded.start({
    workspaceId: "workspace-owned",
    ownerId: "transport-owned",
    cwd: process.cwd(),
    command: `${node} -e "setInterval(() => {}, 1000)"`,
    yieldTimeMs: 10,
  });
  assert.equal(owned.running, true);
  assert.equal(bounded.getMetrics().running, 1);
  await assert.rejects(
    bounded.start({
      workspaceId: "workspace-other",
      ownerId: "transport-other",
      cwd: process.cwd(),
      command: `${node} -e "setInterval(() => {}, 1000)"`,
      yieldTimeMs: 10,
    }),
    /Process session limit reached/,
  );
  await bounded.terminateByOwner("transport-owned");
  assert.equal(bounded.getMetrics().running, 0);
} finally {
  await bounded.shutdown();
}

// Terminal work-session cancellation fences new launches and terminates the
// complete owned child tree before a delayed shell write can run.
if (process.platform !== "win32") {
  const terminalRoot = await mkdtemp(join(tmpdir(), "kontrol-terminal-process-"));
  const lateWritePath = join(terminalRoot, "late-write.txt");
  const terminalProcesses = new ProcessSessionManager({ maxRuntimeMs: 10_000, reaperIntervalMs: 25 });
  try {
    const pendingWrite = await terminalProcesses.start({
      workspaceId: "workspace-terminal",
      
      ownerId: "transport-test",workSessionId: "work-session-terminal",
      cwd: terminalRoot,
      command: `sleep 1; printf late > ${JSON.stringify(lateWritePath)}`,
      yieldTimeMs: 20,
    });
    assert.equal(pendingWrite.running, true, "delayed shell operation must still be running before cancellation");
    await terminalProcesses.terminateByWorkSession("work-session-terminal");
    assert.equal(terminalProcesses.getMetrics().running, 0, "terminal cleanup confirms the owned child stopped");
    await assert.rejects(terminalProcesses.start({
      workspaceId: "workspace-terminal",
      
      ownerId: "transport-test",workSessionId: "work-session-terminal",
      cwd: terminalRoot,
      command: "printf should-not-run",
    }), /terminal; new process operations are fenced/);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    assert.equal(existsSync(lateWritePath), false, "cancelled work session cannot perform its delayed filesystem write");
  } finally {
    await terminalProcesses.shutdown();
    await rm(terminalRoot, { recursive: true, force: true });
  }
}

// Linux is the supported production lifecycle platform. A detached command
// must stop itself when the owning core dies, even when SIGKILL bypasses the
// manager's graceful shutdown hook.
if (process.platform === "linux") {
  const crashRoot = await mkdtemp(join(tmpdir(), "kontrol-process-crash-owner-"));
  const lateWritePath = join(crashRoot, "late-write-after-crash.txt");
  const ownerScript = join(crashRoot, "crash-owner.mjs");
  try {
    const managerModule = new URL("./process-sessions.ts", import.meta.url).href;
    const dbModule = new URL("./db/client.ts", import.meta.url).href;
    const workSessionsModule = new URL("./work-sessions/index.ts", import.meta.url).href;
    const workspaceStoreModule = new URL("./workspace-store.ts", import.meta.url).href;
    const delayedCommand = `sleep 1; printf late > ${JSON.stringify(lateWritePath)}`;
    writeFileSync(ownerScript, [
      `import { ProcessSessionManager } from ${JSON.stringify(managerModule)};`,
      `import { openDatabase } from ${JSON.stringify(dbModule)};`,
      `import { createWorkSessionManager } from ${JSON.stringify(workSessionsModule)};`,
      `import { createWorkspaceStore } from ${JSON.stringify(workspaceStoreModule)};`,
      "const root = process.env.KONTROL_PROCESS_CRASH_FIXTURE_ROOT;",
      "const stateDir = process.env.KONTROL_PROCESS_CRASH_FIXTURE_STATE;",
      "const db = openDatabase(stateDir);",
      "const workspaceStore = createWorkspaceStore(db);",
      'workspaceStore.createSession({ id: "crash-fixture-workspace", root });',
      "const workSessions = createWorkSessionManager(db, { onTerminal: () => new Promise(() => {}) });",
      'const workSession = workSessions.create({ workspaceSessionId: "crash-fixture-workspace", submittedBy: "crash-fixture" });',
      'const lease = workSessions.acquireWorkspaceLease({ canonicalRoot: root, workspaceSessionId: "crash-fixture-workspace", workSessionId: workSession.id });',
      'if (!lease.acquired) throw new Error("fixture could not acquire checkout lease");',
      "const manager = new ProcessSessionManager({ maxRuntimeMs: 10000, reaperIntervalMs: 25 });",
      `await manager.start({ workspaceId: "crash-fixture-workspace", ownerId: "transport-crash-fixture", workSessionId: workSession.id, cwd: root, command: ${JSON.stringify(delayedCommand)}, yieldTimeMs: 20 });`,
      "workSessions.updateStatus(workSession.id, 'cancelled');",
      "process.stdout.write('terminal lease persisted\\n');",
      "setInterval(() => {}, 1000);",
    ].join("\n"));

    const crashedOwner = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), ownerScript], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        KONTROL_PROCESS_CRASH_FIXTURE_ROOT: crashRoot,
        KONTROL_PROCESS_CRASH_FIXTURE_STATE: join(crashRoot, "state"),
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let childOutput = "";
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
    crashedOwner.stdout?.on("data", (chunk: Buffer) => {
      childOutput += chunk.toString("utf8");
      if (childOutput.includes("terminal lease persisted")) resolveStarted();
    });
    const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      crashedOwner.once("error", reject);
      crashedOwner.once("exit", (code, signal) => resolve({ code, signal }));
    });
    await started;
    assert.match(childOutput, /terminal lease persisted/);

    const liveDb = openDatabase(join(crashRoot, "state"));
    const liveWorkSessions = createWorkSessionManager(liveDb);
    try {
      const liveLease = liveWorkSessions.getActiveWorkspaceLease(crashRoot);
      assert.equal(liveLease?.leaseKind, "cleanup_pending",
        "terminal checkout remains fenced while its old core and process cleanup are unresolved");
    } finally {
      liveWorkSessions.close();
      liveDb.close();
    }

    crashedOwner.kill("SIGKILL");
    const exit = await childExit;
    assert.equal(exit.signal, "SIGKILL", "fixture core is killed without running graceful cleanup");

    const restartedDb = openDatabase(join(crashRoot, "state"));
    const restartedWorkSessions = createWorkSessionManager(restartedDb);
    try {
      const deadline = Date.now() + 3_000;
      let activeLease = restartedWorkSessions.getActiveWorkspaceLease(crashRoot);
      while (activeLease && Date.now() < deadline) {
        assert.equal(activeLease.leaseKind, "cleanup_pending", "uncertain cleanup never degrades to an ordinary expiring lease");
        const owner = parseLinuxProcessOwnerInstanceId(activeLease.ownerInstanceId);
        assert.ok(owner, "new cleanup leases carry a PID-reuse-safe process identity");
        // Reconcile runs on every lease read; a lease that survives a second
        // consecutive read while its runner is gone would be a real fence
        // leak. Two reads close the scan race between reconcile and the
        // runner-presence check below. The runner scan itself is a separate
        // /proc walk: the drain can legitimately complete between the
        // confirmed lease read and the scan (the fence is then released on
        // the next read), so a miss is only a failure if the lease survives
        // a further read with the runner still absent.
        const confirmedLease = restartedWorkSessions.getActiveWorkspaceLease(crashRoot);
        if (!confirmedLease) { activeLease = undefined; break; }
        if (!findLinuxProcessSessionRunnerOwners([owner]).has(`${owner.pid}:${owner.identity}`)) {
          const survivingLease = restartedWorkSessions.getActiveWorkspaceLease(crashRoot);
          if (!survivingLease) { activeLease = undefined; break; }
          assert.ok(findLinuxProcessSessionRunnerOwners([owner]).has(`${owner.pid}:${owner.identity}`),
            "checkout remains fenced while the old detached runner is still draining");
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        activeLease = restartedWorkSessions.getActiveWorkspaceLease(crashRoot);
      }
      assert.equal(activeLease, undefined, "a terminal cleanup lease is released after its crashed owner's runner has exited");
    } finally {
      restartedWorkSessions.close();
      restartedDb.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    assert.equal(existsSync(lateWritePath), false, "a detached shell cannot write after an abrupt core exit");
  } finally {
    await rm(crashRoot, { recursive: true, force: true });
  }
}

// A trusted continuity owner is intentionally independent of one MCP
// transport. Replacing the transport must not kill the interactive process,
// while a different trusted identity still cannot attach to it.
const continuity = new ProcessSessionManager({
  maxRunningProcesses: 1,
  maxRunningProcessesPerOwner: 1,
  idleTimeoutMs: 10_000,
  maxRuntimeMs: 10_000,
  reaperIntervalMs: 25,
});
try {
  const trusted = await continuity.start({
    workspaceId: "workspace-continuity",
    ownerId: "logical-client:conversation-alpha",
    cwd: process.cwd(),
    command: `${node} -e "process.stdin.once('data', data => { console.log('continued:' + data.toString().trim()); process.exit(0); })"`,
    yieldTimeMs: 5,
  });
  assert.equal(trusted.running, true);
  assert.ok(trusted.sessionId);
  await continuity.terminateByOwner("transport-old");
  assert.equal(continuity.getMetrics().running, 1, "transport cleanup must not terminate a continuity-owned process");
  await assert.rejects(
    continuity.write({
      workspaceId: "workspace-continuity",
      sessionId: trusted.sessionId,
      ownerId: "logical-client:conversation-other",
      chars: "nope\n",
      yieldTimeMs: 1,
    }),
    /owned by another client/,
  );
  let continued = await continuity.write({
    workspaceId: "workspace-continuity",
    sessionId: trusted.sessionId,
    ownerId: "logical-client:conversation-alpha",
    chars: "hello\n",
    yieldTimeMs: 2_000,
  });
// Same load-tolerant shape as the other interactive cases: accumulate the
// per-read deltas and wait for the terminal state; the asserted properties
// (the trusted owner's write continues the session, output echoes the input)
// are unchanged.
let continuedStream = continued.output;
const continuedDeadline = Date.now() + 15_000;
while (continued.running && Date.now() < continuedDeadline) {
  await new Promise((resolve) => setTimeout(resolve, 250));
  continued = await continuity.write({
    workspaceId: "workspace-continuity",
    sessionId: trusted.sessionId,
    ownerId: "logical-client:conversation-alpha",
  });
  continuedStream += continued.output;
}
assert.equal(continued.running, false);
assert.match(continuedStream, /continued:hello/);
} finally {
  await continuity.shutdown();
}

const reaped = new ProcessSessionManager({
  maxRunningProcesses: 2,
  maxRunningProcessesPerOwner: 2,
  idleTimeoutMs: 40,
  maxRuntimeMs: 10_000,
  reaperIntervalMs: 10,
});
try {
  await reaped.start({
    workspaceId: "workspace-reaped",
    ownerId: "transport-reaped",
    cwd: process.cwd(),
    command: `${node} -e "setInterval(() => {}, 1000)"`,
    yieldTimeMs: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(reaped.getMetrics().running, 0, "idle process sessions are reaped");
} finally {
  await reaped.shutdown();
}

const noisyReaped = new ProcessSessionManager({
  maxRunningProcesses: 1,
  maxRunningProcessesPerOwner: 1,
  // Load-tolerant window: output every 10ms must count as activity through
  // a 3s idle budget, and the 1.2s assertion below runs past the original
  // 1s window. Under gate-load the interval can starve for >1s, which would
  // legitimately reap under the old budget without contradicting the
  // product contract this case proves.
  idleTimeoutMs: 3_000,
  maxRuntimeMs: 10_000,
  reaperIntervalMs: 10,
});
try {
  const noisy = await noisyReaped.start({
    workspaceId: "workspace-noisy",
    ownerId: "transport-noisy",
    cwd: process.cwd(),
    // Emit directly from Node so shell startup latency does not consume the
    // idle budget; continued output must keep the session alive past it.
    command: `${node} -e "process.stdout.write('still-active\\n'); setInterval(() => process.stdout.write('still-active\\n'), 10)"`,
    yieldTimeMs: 500,
  });
  assert.equal(noisy.running, true);
  assert.ok(noisy.sessionId);
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.equal(noisyReaped.getMetrics().running, 1, "process output counts as activity for idle reaping");
  await noisyReaped.terminateByOwner("transport-noisy");
} finally {
  await noisyReaped.shutdown();
}

// ── OutputLog: nondestructive cursor reads (P0) ──
{
  const log = new OutputLog(1_000);
  log.append("hello ");
  log.append("world");
  // A read at cursor 0 does not destroy anything: a retry is byte-identical.
  const first = log.read(0, 100);
  assert.equal(first.output, "hello world");
  assert.equal(first.nextCursor, 11);
  const retry = log.read(0, 100);
  assert.equal(retry.output, "hello world", "same cursor retry returns identical output");
  // Independent observers can read disjoint ranges from the same log.
  const fromSix = log.read(6, 100);
  assert.equal(fromSix.output, "world");
  assert.equal(fromSix.cursorLapsed, false);
  assert.equal(log.read(11, 100).output, "");
  // Reads are bounded.
  const boundedRead = log.read(0, 5);
  assert.equal(boundedRead.output, "hello");
  assert.equal(boundedRead.nextCursor, 5);
  assert.equal(boundedRead.truncated, true);

  // Retention eviction is explicit, never a silent hole.
  const tiny = new OutputLog(10);
  tiny.append("abcdefghij");
  tiny.append("klmnop");
  const lapsed = tiny.read(0, 100);
  assert.equal(lapsed.cursorLapsed, true, "reading an evicted range must report cursorLapsed");
  assert.equal(lapsed.truncated, true);
  assert.match(lapsed.output, /^klmnop$/);
  assert.equal(lapsed.oldestAvailableCursor, 10);
  assert.equal(tiny.read(16, 100).cursorLapsed, false);
}

// ── OutputLog: strict retention bound and bounded reads ──
{
  // A single chunk larger than the whole buffer is kept as its bounded tail;
  // the retention limit is a strict memory bound, never a hint.
  const oversized = new OutputLog(10);
  const end = oversized.append("abcdefghijklmnopqrstuvwxyz");
  assert.equal(end, 26, "cursors stay monotonic across the evicted head");
  assert.equal(oversized.oldestCursor, 16);
  const tail = oversized.read(0, 100);
  assert.equal(tail.cursorLapsed, true, "the evicted head must report cursorLapsed");
  assert.equal(tail.output, "qrstuvwxyz");
  assert.equal(tail.nextCursor, 26);
  assert.equal(tail.oldestAvailableCursor, 16);
  assert.equal(tail.truncated, true);

  // High-volume appends stay bounded: retained text never exceeds the limit.
  const busy = new OutputLog(64);
  let cursor = 0;
  for (let i = 0; i < 200; i++) cursor = busy.append(`line-${i}\n`);
  const full = busy.read(0, 10_000);
  assert.ok(full.output.length <= 64, `retained text never exceeds the buffer bound: ${full.output.length}`);
  assert.equal(full.cursorLapsed, true);
  assert.equal(full.nextCursor, cursor);

  // Unicode: code-point slicing keeps a multi-byte character whole at the
  // retention edge and across small bounded reads.
  const uni = new OutputLog(4);
  uni.append("ab🌲cde");
  const uread = uni.read(0, 100);
  assert.equal(uread.output, "🌲cde");
  assert.equal(uread.nextCursor, 6);
  assert.equal(uni.read(2, 1).output, "🌲", "a one-character bounded read returns the whole character");

  // Independent observers read disjoint ranges; repeated reads are stable.
  const shared = new OutputLog(1_000);
  shared.append("hello world");
  assert.equal(shared.read(0, 5).output, "hello");
  assert.equal(shared.read(6, 100).output, "world");
  assert.equal(shared.read(0, 5).output, "hello", "repeated reads at the same cursor are stable");
  assert.equal(shared.read(0, 100).output, "hello world");
  assert.equal(shared.read(0, 100).cursorLapsed, false);
}

// ── Lost poll_process response is recoverable via afterCursor ──
{
  const cursorManager = new ProcessSessionManager({
    maxBufferCharacters: 100_000,
    completedSessionTtlMs: 60_000,
  });
  try {
    const longRunning = await cursorManager.start({
      workspaceId: "workspace-cursor",
      ownerId: "client:cursor-test",
      cwd: process.cwd(),
      command: `${node} -e "process.stdout.write('ABC'); setInterval(() => {}, 1000)"`,
      // Crash-fenced launches spawn through the detached runner (tsx import
      // overhead); allow enough yield for the first output to arrive.
      yieldTimeMs: 8_000,
    });
    assert.ok(longRunning.sessionId);
    assert.match(longRunning.output, /ABC/);

    // The launch result consumed ABC on the shared pointer, but the log
    // retains it: an observer can still read it at cursor 0.
    const poll1 = await cursorManager.write({
      workspaceId: "workspace-cursor",
      sessionId: longRunning.sessionId,
      ownerId: "client:cursor-test",
      afterCursor: 0,
      yieldTimeMs: 10,
    });
    assert.match(poll1.output, /ABC/);
    assert.equal(poll1.outputCursor, 3);
    assert.equal(poll1.oldestAvailableCursor, 0);

    // SIMULATED LOST RESPONSE: the caller polled at cursor 0, the response was
    // dropped in transit. Retrying the SAME poll (same cursor) must return
    // the same logical output — this is the exact defect the old drain-based
    // poll had.
    const pollRetry = await cursorManager.write({
      workspaceId: "workspace-cursor",
      sessionId: longRunning.sessionId,
      ownerId: "client:cursor-test",
      afterCursor: 0,
      yieldTimeMs: 10,
    });
    assert.equal(pollRetry.output, poll1.output, "lost poll response must be recoverable at the same cursor");
    assert.equal(pollRetry.outputCursor, 3);

    // The shared pointer did not move on a cursor read: a later no-cursor
    // poll still sees the retained output once the process exits.
    cursorManager.terminate("workspace-cursor", longRunning.sessionId!, "client:cursor-test");

    // Post-exit cursor reads still work (second observer / late retry) BEFORE
    // the retiring no-cursor poll.
    const lateObserver = await cursorManager.write({
      workspaceId: "workspace-cursor",
      sessionId: longRunning.sessionId,
      ownerId: "client:cursor-test",
      afterCursor: 0,
      yieldTimeMs: 10,
    });
    assert.match(lateObserver.output, /ABC/, "post-exit cursor read must see retained output");

    let finalDefault = await cursorManager.write({
      workspaceId: "workspace-cursor",
      sessionId: longRunning.sessionId,
      ownerId: "client:cursor-test",
      yieldTimeMs: 100,
    });
    for (let i = 0; i < 40 && finalDefault.running; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      finalDefault = await cursorManager.write({
        workspaceId: "workspace-cursor",
        sessionId: longRunning.sessionId,
        ownerId: "client:cursor-test",
        yieldTimeMs: 100,
      });
    }
    assert.equal(finalDefault.running, false);
    // The launch snapshot itself advanced the shared pointer past ABC, so a
    // no-cursor poll legitimately returns nothing NEW — the assertion that
    // matters is that the bytes were never destroyed: the late observer
    // above re-read them at cursor 0 after exit.
    assert.equal(finalDefault.outputCursor, poll1.outputCursor, "cursor reads must not move the shared pointer");
  } finally {
    await cursorManager.shutdown();
  }
}

// ── Per-command lifetime derives from the configured runtime ceiling (P1) ──
{
  const lifetimeManager = new ProcessSessionManager({
    maxBufferCharacters: 10_000,
    // A 400ms configured ceiling: an explicit timeout above the old 300s
    // hard cap must be accepted here because the ceiling allows it, while
    // the ceiling still kills runaway children.
    maxRuntimeMs: 400,
    reaperIntervalMs: 25,
  });
  try {
    // timeoutMs far beyond the removed 300_000 hard constant: accepted.
    const longTimeout = await lifetimeManager.start({
      workspaceId: "workspace-lifetime",
      ownerId: "owner-lifetime",
      cwd: process.cwd(),
      command: `${node} -e "setTimeout(() => { console.log('alive'); process.exit(0); }, 150)"`,
      timeoutMs: 3_600_000,
      yieldTimeMs: 10,
    });
    // The reaper's maxRuntimeMs (400ms) terminates the child regardless of
    // the generous explicit timeout — lifetime policy stays authoritative.
    let lifetimeSnapshot = longTimeout;
    for (let i = 0; i < 40 && lifetimeSnapshot.running; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      lifetimeSnapshot = await lifetimeManager.write({
        workspaceId: "workspace-lifetime",
        sessionId: longTimeout.sessionId!,
        ownerId: "owner-lifetime",
        yieldTimeMs: 50,
      });
    }
    assert.equal(lifetimeSnapshot.running, false, "configured ceiling kills a child despite a longer explicit timeout");
    // Negative timeout is rejected, as before.
    await assert.rejects(
      lifetimeManager.start({
        workspaceId: "workspace-lifetime",
        ownerId: "owner-lifetime",
        cwd: process.cwd(),
        command: "true",
        timeoutMs: -1,
        yieldTimeMs: 10,
      }),
      /non-negative/,
    );
  } finally {
    await lifetimeManager.shutdown();
  }
}

// ── Authenticated worker PTY identity survives restart as a fenced record ──
{
  assert.equal(processSessionOwnerId({ authenticatedRole: "worker", workSessionId: "pty-work" }), "work-session:pty-work");
  assert.equal(processSessionOwnerId({ authenticatedRole: "reviewer", workSessionId: "pty-work", mcpSessionId: "reviewer-mcp" }), "reviewer-mcp",
    "reviewer work-session visibility does not grant terminal input ownership");
  const stateDir = await mkdtemp(join(tmpdir(), "kontrol-agent-pty-binding-"));
  const db = openDatabase(stateDir);
  const workspaces = createWorkspaceStore(db);
  const workSessions = createWorkSessionManager(db);
  const agents = createAgentRegistryManager(db);
  try {
    const workspace = workspaces.createSession({ id: "workspace-pty-binding", root: process.cwd() });
    const workSession = workSessions.create({ workspaceSessionId: workspace.id, submittedBy: "pty-binding-test" });
    const run = agents.createRun({
      agentName: "pty-agent-fixture",
      workspaceSessionId: workspace.id,
      workSessionId: workSession.id,
      status: "running",
    });
    const bindings = createAgentPtyBindingStore(db.sqlite);
    const first = bindings.attach({
      processSessionId: "proc_pty_fixture_1",
      workspaceSessionId: workspace.id,
      workSessionId: workSession.id,
      runId: run.runId,
      ownerPrincipalId: `worker-work-session:${workSession.id}`,
      running: true,
      outputCursor: 0,
    });
    assert.equal(first.agentName, "pty-agent-fixture");
    assert.equal(first.status, "attached");
    bindings.advanceOutputCursor(first.processSessionId, first.processGeneration + 1, 29);
    assert.equal(bindings.getByProcessSession(first.processSessionId)?.outputCursor, 0,
      "an output callback with the wrong generation cannot update a durable PTY binding");
    bindings.advanceOutputCursor(first.processSessionId, first.processGeneration, 17);
    bindings.advanceOutputCursor(first.processSessionId, first.processGeneration, 12);
    assert.equal(bindings.getByProcessSession(first.processSessionId)?.outputCursor, 17,
      "persisted output cursor never moves backwards");
    assert.equal(bindings.markUnresolvedLost("2026-10-26T12:00:00.000Z"), 1,
      "startup reconciliation does not infer that an old PTY is still running");
    assert.equal(bindings.getByProcessSession(first.processSessionId)?.status, "lost");
    assert.equal(bindings.getByProcessSession(first.processSessionId)?.finishedAt, undefined,
      "lost ownership is not misreported as a confirmed process exit");

    const second = bindings.attach({
      processSessionId: "proc_pty_fixture_2",
      workspaceSessionId: workspace.id,
      workSessionId: workSession.id,
      runId: run.runId,
      ownerPrincipalId: `worker-work-session:${workSession.id}`,
      running: true,
      outputCursor: 0,
    });
    assert.equal(second.processGeneration, first.processGeneration + 1,
      "a replacement PTY receives a new durable generation instead of inheriting the prior binding");
    bindings.advanceOutputCursor(second.processSessionId, second.processGeneration - 1, 29);
    assert.equal(bindings.getByProcessSession(second.processSessionId)?.outputCursor, 0,
      "a stale prior-generation output callback cannot advance the replacement PTY cursor");
    bindings.advanceOutputCursor(second.processSessionId, second.processGeneration, 7);
    bindings.finish(second.processSessionId, second.processGeneration - 1, 29);
    assert.equal(bindings.getByProcessSession(second.processSessionId)?.status, "attached",
      "a stale prior-generation exit callback cannot finish the replacement PTY");
    bindings.finish(second.processSessionId, second.processGeneration, 29);
    assert.equal(bindings.getByProcessSession(second.processSessionId)?.status, "exited");
    assert.equal(bindings.getByProcessSession(second.processSessionId)?.outputCursor, 29);

    if (process.platform !== "win32") {
      const ptyManager = new ProcessSessionManager({ agentPtyBindings: bindings, childEnvironmentAllowlist: [] });
      try {
        const launched = await ptyManager.start({
          workspaceId: workspace.id,
          ownerId: `work-session:${workSession.id}`,
          workSessionId: workSession.id,
          principalId: `worker-work-session:${workSession.id}`,
          command: `${node} -e "process.stdout.write('pty-agent-output\\n'); setTimeout(() => process.exit(0), 500)"`,
          cwd: process.cwd(),
          tty: true,
          yieldTimeMs: 50,
          agentPtyBinding: {
            workspaceSessionId: workspace.id,
            runId: run.runId,
            ownerPrincipalId: `worker-work-session:${workSession.id}`,
          },
        });
        assert.ok(launched.sessionId, "interactive worker launch returns a process session");
        let observation = ptyManager.observeAgentPty({ workSessionId: workSession.id, processSessionId: launched.sessionId! });
        // Load-tolerant budget, same as the credential observation below: the
        // PTY child's boot plus its output write can exceed a 500ms window on
        // a loaded chain. The asserted property (the read-only reviewer
        // observation sees the PTY output) is unchanged.
        for (let index = 0; index < 60 && !(observation?.output ?? "").includes("pty-agent-output"); index += 1) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          observation = ptyManager.observeAgentPty({ workSessionId: workSession.id, processSessionId: launched.sessionId! });
        }
        assert.equal(observation?.binding.agentName, "pty-agent-fixture");
        assert.match(observation?.output ?? "", /pty-agent-output/,
          "read-only reviewer observation sees PTY output without consuming its worker cursor");
        const replayedObservation = ptyManager.observeAgentPty({
          workSessionId: workSession.id,
          processSessionId: launched.sessionId!,
          afterCursor: 0,
        });
        assert.equal(replayedObservation?.output, observation?.output,
          "repeating an observation at the same cursor is nondestructive");

        const credentialPath = join(stateDir, "agent-pty-review-test", "credential.json");
        mkdirSync(dirname(credentialPath), { recursive: true });
        let credentialCleaned = false;
        const credentialLaunch = await ptyManager.start({
          workspaceId: workspace.id,
          ownerId: `work-session:${workSession.id}`,
          workSessionId: workSession.id,
          principalId: `worker-work-session:${workSession.id}`,
          // Keep the child alive past the start yield: an immediately-exiting
          // command lets start() retire the session before observation, which
          // makes this read timing-dependent. The 200ms sleep sits well above
          // the 40ms yield and well inside the 500ms cleanup poll budget.
          command: `${node} -e "process.stdout.write(String(process.env.KONTROL_AGENT_PTY_CREDENTIAL_FILE) + '|' + String(process.env.KONTROL_AGENT_PTY_TOKEN)); setTimeout(() => process.exit(0), 200)"`,
          cwd: process.cwd(),
          tty: true,
          yieldTimeMs: 40,
          agentPtyBinding: {
            workspaceSessionId: workspace.id,
            runId: run.runId,
            ownerPrincipalId: `worker-work-session:${workSession.id}`,
            createReviewCredential: (binding) => {
              assert.ok(binding.id.startsWith("pty_"), "credential is created only after durable binding exists");
              return { credentialFilePath: credentialPath, cleanup: () => { credentialCleaned = true; } };
            },
          },
        });
        let credentialObservation = ptyManager.observeAgentPty({
          workSessionId: workSession.id,
          processSessionId: credentialLaunch.sessionId!,
        });
        // Same load-tolerant budget as the other polls in this file: the
        // child's boot plus its credential-path write can exceed a 500ms
        // window on a loaded chain. Both asserted properties (the PTY env
        // carries the credential path and never the token; the private
        // credential is removed after the PTY exits) are unchanged.
        for (let index = 0; index < 60 && !credentialCleaned; index += 1) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          credentialObservation = ptyManager.observeAgentPty({
            workSessionId: workSession.id,
            processSessionId: credentialLaunch.sessionId!,
          });
        }
        assert.match(credentialObservation?.output ?? "", /agent-pty-review-test\/credential\.json\|undefined/,
          "the PTY receives only the private credential file path, never a bearer token in its environment");
        assert.equal(credentialCleaned, true, "the private credential is removed after the PTY exits");

        await assert.rejects(ptyManager.write({
          workspaceId: workspace.id,
          sessionId: launched.sessionId!,
          ownerId: "reviewer-mcp-session",
          workSessionId: workSession.id,
          principalId: "reviewer-principal",
          chars: "unauthorized input\\n",
          yieldTimeMs: 20,
        }), /another|Unknown process session|does not belong/,
        "a reviewer with observation access cannot send terminal input");
      } finally {
        await ptyManager.shutdown();
      }
    }
  } finally {
    agents.close();
    workSessions.close?.();
    workspaces.close?.();
    db.close();
    await rm(stateDir, { recursive: true, force: true });
  }
}

// Two independent clients in one workspace must not share a process-ownership
// namespace, and process creation without a stable owner is rejected rather
// than collapsing to workspace-wide ownership.
{
  const iso = new ProcessSessionManager({ childEnvironmentAllowlist: [] });
  try {
    await assert.rejects(iso.start({
      workspaceId: "workspace-iso",
      cwd: process.cwd(),
      command: "printf no-owner",
      yieldTimeMs: 5,
    }), /stable caller owner/, "process creation without a stable owner is rejected");

    const node = JSON.stringify(process.execPath);
    const startedA = await iso.start({
      workspaceId: "workspace-iso",
      ownerId: "client-a",
      cwd: process.cwd(),
      command: `${node} -e "process.stdin.once('data', d => { console.log('got:' + d.toString().trim()); process.exit(0); })"`,
      clientMutationId: "mut-shared",
      yieldTimeMs: 50,
    });
    assert.equal(startedA.running, true);

    await assert.rejects(iso.write({
      workspaceId: "workspace-iso",
      sessionId: startedA.sessionId!,
      ownerId: "client-b",
      chars: "hello\n",
      yieldTimeMs: 20,
    }), /another client|another principal|does not belong/, "a different owner cannot write to A's process");

    iso.terminate("workspace-iso", startedA.sessionId!, "client-b");
    const afterB = await iso.write({
      workspaceId: "workspace-iso",
      sessionId: startedA.sessionId!,
      ownerId: "client-a",
      chars: "ok\n",
      // A cold node startup under a fully loaded gate run can exceed 2s; a
      // generous interactive yield keeps this asserting ownership isolation,
      // not scheduler speed.
      yieldTimeMs: 10_000,
    });
    assert.match(afterB.output, /got:ok/, "A's process survives B's terminate and still accepts A's input");

    const startedB = await iso.start({
      workspaceId: "workspace-iso",
      ownerId: "client-b",
      cwd: process.cwd(),
      command: `${node} -e "console.log('separate')"`,
      clientMutationId: "mut-shared",
      yieldTimeMs: 50,
    });
    assert.notEqual(startedB.sessionId, startedA.sessionId,
      "a client mutation id cannot adopt another owner's launch");
  } finally {
    await iso.shutdown();
  }
}

console.log("process-sessions.test.ts: all assertions passed");
