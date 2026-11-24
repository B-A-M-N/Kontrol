import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db/client.js";
import {
  createMutationReceiptStore,
  createRuntimeLockGenerationLiveness,
  retryableMutationValidationResult,
  runWithMutationReceipt,
  type MutationReceiptStore,
} from "./mutation-receipts.js";
import { processStartToken, runtimeLockPath } from "./runtime-lock.js";

const stateDir = mkdtempSync(join(tmpdir(), "kontrol-mutation-receipts-"));
let database = openDatabase(stateDir);
try {
  let store = createMutationReceiptStore(database);
  let executions = 0;
  const execute = async () => {
    executions += 1;
    return { content: [{ type: "text" as const, text: "committed" }], structuredContent: { executions } };
  };

  const first = await runWithMutationReceipt({
    store,
    principalId: "conversation:test",
    operation: "test_mutation",
    clientMutationId: "mutation-1",
    request: { b: 2, a: 1 },
    execute,
  });
  assert.equal(first.structuredContent.executions, 1);

  const replay = await runWithMutationReceipt({
    store,
    principalId: "conversation:test",
    operation: "test_mutation",
    clientMutationId: "mutation-1",
    request: { a: 1, b: 2 },
    execute,
  });
  assert.deepEqual(replay, first, "canonical request ordering replays the durable result");
  assert.equal(executions, 1, "a response retry does not execute the mutation twice");

  const conflict = await runWithMutationReceipt({
    store,
    principalId: "conversation:test",
    operation: "test_mutation",
    clientMutationId: "mutation-1",
    request: { a: 99 },
    execute,
  });
  assert.equal((conflict as { isError?: boolean }).isError, true, "reusing an ID with different content is rejected");
  assert.equal(executions, 1);

  store.begin({
    principalId: "conversation:test",
    operation: "pending_mutation",
    clientMutationId: "mutation-pending",
    request: { value: true },
  });
  const pending = await runWithMutationReceipt({
    store,
    principalId: "conversation:test",
    operation: "pending_mutation",
    clientMutationId: "mutation-pending",
    request: { value: true },
    execute,
  });
  assert.equal((pending as { isError?: boolean }).isError, true, "an unresolved receipt fails closed instead of replaying the mutation");
  assert.equal(executions, 1);

  let releaseConcurrent!: () => void;
  let concurrentStarted!: () => void;
  const concurrentStartedPromise = new Promise<void>((resolve) => { concurrentStarted = resolve; });
  const concurrentBarrier = new Promise<void>((resolve) => { releaseConcurrent = resolve; });
  let concurrentExecutions = 0;
  const concurrentExecute = async () => {
    concurrentExecutions += 1;
    concurrentStarted();
    await concurrentBarrier;
    return { content: [{ type: "text" as const, text: "concurrent" }] };
  };
  const firstConcurrent = runWithMutationReceipt({
    store,
    principalId: "conversation:test",
    operation: "concurrent_mutation",
    clientMutationId: "mutation-concurrent",
    request: { value: 1 },
    execute: concurrentExecute,
  });
  await concurrentStartedPromise;
  const secondConcurrent = await runWithMutationReceipt({
    store,
    principalId: "conversation:test",
    operation: "concurrent_mutation",
    clientMutationId: "mutation-concurrent",
    request: { value: 1 },
    execute: concurrentExecute,
  });
  assert.equal((secondConcurrent as { isError?: boolean }).isError, true, "a concurrent retry cannot execute a pending mutation");
  releaseConcurrent();
  await firstConcurrent;
  assert.equal(concurrentExecutions, 1);

  let failedExecutions = 0;
  const failed = await runWithMutationReceipt({
    store,
    principalId: "conversation:test",
    operation: "failed_mutation",
    clientMutationId: "mutation-failed",
    request: { value: 1 },
    execute: async () => {
      failedExecutions += 1;
      throw new Error("handler failed");
    },
  });
  assert.equal((failed as { isError?: boolean }).isError, true, "handler errors are durable outcomes");
  const failedReplay = await runWithMutationReceipt({
    store,
    principalId: "conversation:test",
    operation: "failed_mutation",
    clientMutationId: "mutation-failed",
    request: { value: 1 },
    execute: async () => {
      failedExecutions += 1;
      return { content: [{ type: "text" as const, text: "must not execute" }] };
    },
  });
  assert.deepEqual(failedReplay, failed);
  assert.equal(failedExecutions, 1);

  let validationExecutions = 0;
  const validationFailure = await runWithMutationReceipt({
    store,
    principalId: "conversation:test",
    operation: "retryable_validation",
    clientMutationId: "mutation-validation",
    request: { verdict: "approve" },
    execute: async () => {
      validationExecutions += 1;
      return retryableMutationValidationResult({
        content: [{ type: "text" as const, text: "approval refused before mutation" }],
        isError: true as const,
      });
    },
  });
  assert.equal((validationFailure as { isError?: boolean }).isError, true);
  const correctedAfterValidation = await runWithMutationReceipt({
    store,
    principalId: "conversation:test",
    operation: "retryable_validation",
    clientMutationId: "mutation-validation",
    request: { verdict: "changes_requested", comments: "corrected instructions" },
    execute: async () => {
      validationExecutions += 1;
      return { content: [{ type: "text" as const, text: "committed correction" }] };
    },
  });
  assert.equal((correctedAfterValidation as { isError?: boolean }).isError, undefined,
    "an explicitly marked pre-mutation validation rejection releases its receipt for corrected input");
  assert.equal(validationExecutions, 2);

  await runWithMutationReceipt({
    store,
    principalId: "conversation:test",
    operation: "corruptible_mutation",
    clientMutationId: "mutation-corrupt",
    request: { value: 1 },
    execute: async () => ({ content: [{ type: "text" as const, text: "stored" }] }),
  });
  database.sqlite.prepare(`update client_mutation_receipts set result_json = ? where client_mutation_id = ?`).run("{not-json", "mutation-corrupt");
  let corruptExecutions = 0;
  const corruptReplay = await runWithMutationReceipt({
    store,
    principalId: "conversation:test",
    operation: "corruptible_mutation",
    clientMutationId: "mutation-corrupt",
    request: { value: 1 },
    execute: async () => {
      corruptExecutions += 1;
      return { content: [{ type: "text" as const, text: "must not execute" }] };
    },
  });
  assert.equal((corruptReplay as { isError?: boolean }).isError, true, "corrupt durable results fail closed");
  assert.equal(corruptExecutions, 0);

  const finalizationFailureStore: MutationReceiptStore = {
    runtimeGenerationId: "gen-finalization-failure-test",
    begin: () => ({
      kind: "new",
      ownership: {
        executionId: "mexec-finalization-failure-1",
        runtimeGenerationId: "gen-finalization-failure-test",
        acquiredAt: new Date().toISOString(),
      },
    }),
    complete: () => { throw new Error("database unavailable"); },
    abandon: () => {},
    takeoverPending: () => ({ acquired: false }),
    resolvePending: () => false,
    reconcile: () => ({ deletedCompleted: 0, pendingSample: [], pendingHasMore: false }),
  };
  const finalizationFailure = await runWithMutationReceipt({
    store: finalizationFailureStore,
    principalId: "conversation:test",
    operation: "unfinalized_mutation",
    clientMutationId: "mutation-unfinalized",
    request: { value: 1 },
    execute: async () => ({ content: [{ type: "text" as const, text: "committed" }] }),
  });
  assert.equal((finalizationFailure as { isError?: boolean }).isError, true, "receipt finalization failure is reported as unknown outcome");

  database.close();
  database = openDatabase(stateDir);
  store = createMutationReceiptStore(database);
  const restartReplay = await runWithMutationReceipt({
    store,
    principalId: "conversation:test",
    operation: "test_mutation",
    clientMutationId: "mutation-1",
    request: { a: 1, b: 2 },
    execute: async () => ({ content: [{ type: "text" as const, text: "must not execute" }] }),
  });
  assert.deepEqual(restartReplay, first, "completed receipts survive database restart");
  assert.equal(executions, 1);

  const maintenance = store.reconcile({ retentionMs: 0, now: new Date(Date.now() + 1_000), limit: 10 });
  assert.ok(maintenance.deletedCompleted >= 1, "completed receipts are pruned only by the bounded retention pass");
  assert.ok(maintenance.pendingSample.some((receipt) => receipt.clientMutationId === "mutation-pending"), "pending receipts remain discoverable for reconciliation");

  // P0 #2 regression: synchronization-barrier concurrent retry MUST NOT abandon
  // or steal ownership of a still-executing pending receipt even when
  // reconcilePending would return { kind: "retry" }.
  {
    let barrierExecutions = 0;
    let enteredBarrier!: () => void;
    const barrierEntered = new Promise<void>((resolve) => { enteredBarrier = resolve; });
    let releaseBarrier!: () => void;
    const barrierRelease = new Promise<void>((resolve) => { releaseBarrier = resolve; });

    const originalPromise = runWithMutationReceipt({
      store,
      principalId: "conversation:barrier",
      operation: "concurrent_settlement",
      clientMutationId: "mutation-barrier-1",
      request: { verdict: "approve" },
      reconcilePending: () => ({ kind: "retry" }),
      execute: async () => {
        barrierExecutions += 1;
        const ordinal = barrierExecutions;
        enteredBarrier();
        await barrierRelease;
        return { ordinal };
      },
    });

    await barrierEntered;

    // 1. Concurrent retry on the SAME store while original is paused at barrier:
    let retryReconcileCalls = 0;
    const concurrentRetry = await runWithMutationReceipt({
      store,
      principalId: "conversation:barrier",
      operation: "concurrent_settlement",
      clientMutationId: "mutation-barrier-1",
      request: { verdict: "approve" },
      reconcilePending: () => {
        retryReconcileCalls += 1;
        return { kind: "retry" };
      },
      execute: async () => {
        barrierExecutions += 1;
        return { ordinal: barrierExecutions };
      },
    });
    assert.equal((concurrentRetry as { isError?: boolean }).isError, true, "concurrent retry while live owner executes must be fenced");
    assert.equal(retryReconcileCalls, 0, "reconcilePending MUST NOT even run while live owner is still executing");
    assert.equal(barrierExecutions, 1, "original execution MUST be the sole execution");

    // 2. Concurrent retry from a SECOND independent SQLite connection with a different generation ID:
    const secondDb = openDatabase(stateDir);
    try {
      const secondStore = createMutationReceiptStore(secondDb, { runtimeGenerationId: "gen-second-connection" });
      const secondConnRetry = await runWithMutationReceipt({
        store: secondStore,
        principalId: "conversation:barrier",
        operation: "concurrent_settlement",
        clientMutationId: "mutation-barrier-1",
        request: { verdict: "approve" },
        reconcilePending: () => ({ kind: "retry" }),
        execute: async () => {
          barrierExecutions += 1;
          return { ordinal: barrierExecutions };
        },
      });
      assert.equal((secondConnRetry as { isError?: boolean }).isError, true, "second SQLite connection MUST NOT steal live in-flight ownership");
      assert.equal(barrierExecutions, 1);
    } finally {
      secondDb.close();
    }

    releaseBarrier();
    const originalResult = await originalPromise;
    assert.deepEqual(originalResult, { ordinal: 1 }, "original execution must complete cleanly without losing receipt ownership");
    assert.equal(barrierExecutions, 1, "exactly one execution total");

    // 3. Post-completion retry replays immutable result cleanly:
    const replayAfterBarrier = await runWithMutationReceipt({
      store,
      principalId: "conversation:barrier",
      operation: "concurrent_settlement",
      clientMutationId: "mutation-barrier-1",
      request: { verdict: "approve" },
      execute: async () => {
        barrierExecutions += 1;
        return { ordinal: barrierExecutions };
      },
    });
    assert.deepEqual(replayAfterBarrier, { ordinal: 1 });
    assert.equal(barrierExecutions, 1);
  }

  // P0 #2 regression: runtime-generation takeover after owner generation dies!
  {
    const deadGen = "gen-crashed-dead-999";
    const now = new Date().toISOString();
    const req = { verdict: "changes_requested", comments: "Fix typo" };
    // Simulate a dead process that inserted a pending receipt and crashed before commit:
    const deadStore = createMutationReceiptStore(database, { runtimeGenerationId: deadGen });
    const deadBegin = deadStore.begin({
      principalId: "conversation:takeover",
      operation: "crash_takeover",
      clientMutationId: "mutation-takeover-1",
      request: req,
    });
    assert.equal(deadBegin.kind, "new");
    // Simulate process death by releasing in-process liveness tracking without completing the DB row:
    deadStore.releaseExecution?.(deadBegin.ownership.executionId);
    assert.ok(now);

    // Live generation sees dead generation -> abandoned_owner -> atomic takeover -> executes ONCE:
    const liveStore = createMutationReceiptStore(database, {
      runtimeGenerationId: "gen-recovered-live-1000",
      isGenerationAlive: (gen) => gen !== deadGen,
    });
    let recoveredExecutions = 0;
    const recovered = await runWithMutationReceipt({
      store: liveStore,
      principalId: "conversation:takeover",
      operation: "crash_takeover",
      clientMutationId: "mutation-takeover-1",
      request: req,
      reconcilePending: () => ({ kind: "retry" }),
      execute: async () => {
        recoveredExecutions += 1;
        return { recovered: true, count: recoveredExecutions };
      },
    });
    assert.deepEqual(recovered, { recovered: true, count: 1 }, "new runtime generation must safely take over abandoned pending receipt and execute once");
    assert.equal(recoveredExecutions, 1);

    // Subsequent retry replays cleanly:
    const replayed = await runWithMutationReceipt({
      store: liveStore,
      principalId: "conversation:takeover",
      operation: "crash_takeover",
      clientMutationId: "mutation-takeover-1",
      request: req,
      execute: async () => {
        recoveredExecutions += 1;
        return { recovered: true, count: recoveredExecutions };
      },
    });
    assert.deepEqual(replayed, { recovered: true, count: 1 });
    assert.equal(recoveredExecutions, 1);
  }

  // P1 #5 regression: runtime.lock generation liveness distinguishes alive,
  // terminated, and ambiguous ownership, and unfenced complete/abandon throws.
  {
    const lockDir = mkdtempSync(join(tmpdir(), "kontrol-receipt-lock-"));
    try {
      const writeLock = (generationId: string, pid = process.pid) => {
        writeFileSync(
          runtimeLockPath(lockDir),
          JSON.stringify({
            lockToken: `tok-${generationId}`,
            launcher: "systemd",
            launcherPid: pid,
            launcherStartToken: processStartToken(pid),
            generationId,
            buildId: "build-test",
            artifactPath: "/tmp/kontrol-test",
            port: 7676,
            acquiredAt: new Date().toISOString(),
          }),
          "utf8",
        );
      };

      const ownerGen = "gen-lock-owner-1";
      const currentGen = "gen-lock-current-2";
      const foreignGen = "gen-lock-third-3";
      const req = { action: "settle" };

      const ownerStore = createMutationReceiptStore(database, { runtimeGenerationId: ownerGen });
      const b1 = ownerStore.begin({
        principalId: "conversation:lock-test",
        operation: "lock_liveness_op",
        clientMutationId: "mutation-lock-1",
        request: req,
      });
      assert.equal(b1.kind, "new");
      ownerStore.releaseExecution?.(b1.ownership.executionId);

      // Unfenced complete() / abandon() without executionId MUST throw on schema 143:
      assert.throws(
        () => ownerStore.complete({
          principalId: "conversation:lock-test",
          operation: "lock_liveness_op",
          clientMutationId: "mutation-lock-1",
          request: req,
          result: { ok: true },
        }),
        /requires the acquired executionId/i,
        "unfenced complete() without executionId must fail closed when ownership columns exist",
      );
      assert.throws(
        () => ownerStore.abandon({
          principalId: "conversation:lock-test",
          operation: "lock_liveness_op",
          clientMutationId: "mutation-lock-1",
          request: req,
        }),
        /requires the acquired executionId/i,
        "unfenced abandon() without executionId must fail closed when ownership columns exist",
      );

      const lockBackedStore = createMutationReceiptStore(database, {
        runtimeGenerationId: currentGen,
        isGenerationAlive: createRuntimeLockGenerationLiveness(lockDir, currentGen),
      });

      // 1. Missing runtime.lock -> ambiguous -> preserve fence!
      let lockExecs = 0;
      const missingLockRes = await runWithMutationReceipt({
        store: lockBackedStore,
        principalId: "conversation:lock-test",
        operation: "lock_liveness_op",
        clientMutationId: "mutation-lock-1",
        request: req,
        reconcilePending: () => ({ kind: "retry" }),
        execute: async () => { lockExecs += 1; return { ok: true }; },
      });
      assert.equal((missingLockRes as { isError?: boolean }).isError, true, "missing runtime.lock must preserve fence (ambiguous)");
      assert.equal(lockExecs, 0);

      // 2. Live runtime.lock owned by ownerGen -> alive -> deny takeover!
      writeLock(ownerGen);
      const aliveOwnerRes = await runWithMutationReceipt({
        store: lockBackedStore,
        principalId: "conversation:lock-test",
        operation: "lock_liveness_op",
        clientMutationId: "mutation-lock-1",
        request: req,
        reconcilePending: () => ({ kind: "retry" }),
        execute: async () => { lockExecs += 1; return { ok: true }; },
      });
      assert.equal((aliveOwnerRes as { isError?: boolean }).isError, true, "live owner runtime.lock must deny takeover");
      assert.equal(lockExecs, 0);

      // 3. Live runtime.lock owned by unrelated third generation -> ambiguous -> preserve fence!
      writeLock(foreignGen);
      const thirdGenRes = await runWithMutationReceipt({
        store: lockBackedStore,
        principalId: "conversation:lock-test",
        operation: "lock_liveness_op",
        clientMutationId: "mutation-lock-1",
        request: req,
        reconcilePending: () => ({ kind: "retry" }),
        execute: async () => { lockExecs += 1; return { ok: true }; },
      });
      assert.equal((thirdGenRes as { isError?: boolean }).isError, true, "unrelated live runtime.lock must preserve fence (ambiguous)");
      assert.equal(lockExecs, 0);

      // 4. Live runtime.lock owned by currentGen -> ownerGen is demonstrably terminated -> permit recovery!
      writeLock(currentGen);
      const recoveredLockRes = await runWithMutationReceipt({
        store: lockBackedStore,
        principalId: "conversation:lock-test",
        operation: "lock_liveness_op",
        clientMutationId: "mutation-lock-1",
        request: req,
        reconcilePending: () => ({ kind: "retry" }),
        execute: async () => { lockExecs += 1; return { recoveredByLock: true }; },
      });
      assert.deepEqual(recoveredLockRes, { recoveredByLock: true }, "currentGen owning live runtime.lock proves prior generation terminated and permits safe takeover");
      assert.equal(lockExecs, 1);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  }

  console.log("mutation-receipts.test.ts: all assertions passed");
} finally {
  database.close();
  rmSync(stateDir, { recursive: true, force: true });
}
