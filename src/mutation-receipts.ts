import { createHash, randomUUID } from "node:crypto";
import type { DatabaseHandle } from "./db/client.js";

export interface MutationExecutionOwnership {
  executionId: string;
  runtimeGenerationId: string;
  acquiredAt: string;
}

export type PendingReceiptDisposition =
  | "executing"
  | "abandoned_owner"
  | "committed_needs_finalization"
  | "outcome_uncertain";

export interface MutationReceiptStoreOptions {
  /** Durable runtime generation identifier (e.g. ServerConfig.launchGenerationId). */
  runtimeGenerationId?: string;
  /** Optional external liveness check for another runtime generation ID. */
  isGenerationAlive?: (runtimeGenerationId: string) => boolean;
}

export interface MutationReceiptStore {
  readonly runtimeGenerationId: string;
  begin(input: {
    principalId: string;
    operation: string;
    clientMutationId?: string;
    request: unknown;
  }): MutationReceiptDecision;
  complete(input: {
    principalId: string;
    operation: string;
    clientMutationId: string;
    request: unknown;
    result: unknown;
    executionId?: string;
  }): void;
  /** Remove a receipt only when a handler explicitly proves that validation
   * rejected the request before any authoritative mutation began. */
  abandon(input: {
    principalId: string;
    operation: string;
    clientMutationId: string;
    request: unknown;
    executionId?: string;
  }): void;
  /**
   * Release process-local in-flight execution tracking for an owned executionId
   * without mutating the durable SQLite row.
   */
  releaseExecution?(executionId: string): void;
  /**
   * Atomically take over an abandoned pending receipt (CAS on prior executionId
   * and runtimeGenerationId) and issue fresh execution ownership so concurrent
   * recoverers can never execute the same mutation twice.
   */
  takeoverPending(input: {
    principalId: string;
    operation: string;
    clientMutationId: string;
    request: unknown;
    expectedExecutionId?: string | null;
    expectedRuntimeGenerationId?: string | null;
  }): { acquired: true; ownership: MutationExecutionOwnership } | { acquired: false };
  /**
   * Resolve a previously pending mutation receipt after crash reconciliation
   * has inspected durable authoritative state. Uses compare-and-swap on
   * `status = 'pending'`, exact `request_hash`, and prior owner identity.
   */
  resolvePending(
    input:
      | {
          principalId: string;
          operation: string;
          clientMutationId: string;
          request: unknown;
          expectedExecutionId?: string | null;
          expectedRuntimeGenerationId?: string | null;
          outcome: "complete";
          result: unknown;
        }
      | {
          principalId: string;
          operation: string;
          clientMutationId: string;
          request: unknown;
          expectedExecutionId?: string | null;
          expectedRuntimeGenerationId?: string | null;
          outcome: "abandon";
        },
  ): boolean;
  /**
   * Reconcile durable receipts without guessing the outcome of a pending
   * mutation. Completed receipts are retained for a bounded period; pending
   * rows are reported and deliberately never deleted because their outcome is
   * not recoverable from the receipt table alone.
   */
  reconcile(input?: { retentionMs?: number; limit?: number; now?: Date }): MutationReceiptMaintenance;
}

export type PendingReceiptReconciliation<T> =
  | { kind: "completed"; result: T }
  | { kind: "stale"; result: T }
  | { kind: "conflict"; message: string }
  | { kind: "retry" }
  | { kind: "uncertain" };

export interface MutationReceiptMaintenance {
  deletedCompleted: number;
  pendingSample: Array<{ principalId: string; operation: string; clientMutationId: string; updatedAt: string }>;
  pendingHasMore: boolean;
}

export type MutationReceiptDecision =
  | { kind: "disabled" }
  | { kind: "new"; ownership: MutationExecutionOwnership }
  | { kind: "replay"; result: unknown }
  | {
      kind: "pending";
      disposition: PendingReceiptDisposition;
      ownerExecutionId?: string | null;
      ownerRuntimeGenerationId?: string | null;
      acquiredAt?: string | null;
    }
  | { kind: "conflict" };

/**
 * Process-wide registry of currently executing mutation IDs keyed by runtime
 * generation. Shared across multiple SQLite handles in the same OS process so a
 * second connection can NEVER misclassify a live in-flight execution as an
 * abandoned crash receipt. Cleared automatically on OS process death.
 */
const LIVE_IN_PROCESS_EXECUTIONS = new Map<string, Set<string>>();

function registerInProcessExecution(runtimeGenerationId: string, executionId: string): void {
  let set = LIVE_IN_PROCESS_EXECUTIONS.get(runtimeGenerationId);
  if (!set) {
    set = new Set<string>();
    LIVE_IN_PROCESS_EXECUTIONS.set(runtimeGenerationId, set);
  }
  set.add(executionId);
}

function unregisterInProcessExecution(runtimeGenerationId: string, executionId: string): void {
  const set = LIVE_IN_PROCESS_EXECUTIONS.get(runtimeGenerationId);
  if (!set) return;
  set.delete(executionId);
  if (set.size === 0) LIVE_IN_PROCESS_EXECUTIONS.delete(runtimeGenerationId);
}

function isInProcessExecutionAlive(runtimeGenerationId: string | null | undefined, executionId: string | null | undefined): boolean {
  if (!runtimeGenerationId || !executionId) return false;
  return LIVE_IN_PROCESS_EXECUTIONS.get(runtimeGenerationId)?.has(executionId) === true;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function requestHash(operation: string, request: unknown): string {
  return createHash("sha256").update(`${operation}\n${canonicalJson(request)}`).digest("hex");
}

function receiptKey(input: { principalId: string; operation: string; clientMutationId: string }): string {
  return `${input.principalId}\u0000${input.operation}\u0000${input.clientMutationId}`;
}

const retryableMutationResultSymbol = Symbol("kontrol.retryable-mutation-validation-result");

/** Mark a returned pre-commit validation rejection as safe to retry after the
 * caller corrects its input. Thrown errors remain ambiguous and are retained. */
export function retryableMutationValidationResult<T extends object>(result: T): T {
  Object.defineProperty(result, retryableMutationResultSymbol, { value: true, configurable: true });
  return result;
}

function isRetryableMutationValidationResult(value: unknown): value is object {
  return Boolean(value && typeof value === "object" && (value as Record<symbol, unknown>)[retryableMutationResultSymbol] === true);
}

function unmarkRetryableMutationValidationResult<T>(value: T): T {
  if (!isRetryableMutationValidationResult(value)) return value;
  delete (value as object & Record<symbol, unknown>)[retryableMutationResultSymbol];
  return value;
}

export function createMutationReceiptStore(
  database: DatabaseHandle,
  options: MutationReceiptStoreOptions = {},
): MutationReceiptStore {
  const runtimeGenerationId = options.runtimeGenerationId?.trim() || `gen_${process.pid}_${randomUUID()}`;
  const hasOwnershipColumns = (() => {
    try {
      const cols = database.sqlite.prepare('pragma table_info("client_mutation_receipts")').all() as Array<{ name: string }>;
      return cols.some((c) => c.name === "execution_id");
    } catch {
      return false;
    }
  })();

  const beginStatement = hasOwnershipColumns
    ? database.sqlite.prepare(`
        insert or ignore into client_mutation_receipts
          (principal_id, operation, client_mutation_id, request_hash, status, execution_id, runtime_generation_id, acquired_at, created_at, updated_at)
        values (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
      `)
    : database.sqlite.prepare(`
        insert or ignore into client_mutation_receipts
          (principal_id, operation, client_mutation_id, request_hash, status, created_at, updated_at)
        values (?, ?, ?, ?, 'pending', ?, ?)
      `);
  const readStatement = hasOwnershipColumns
    ? database.sqlite.prepare(`
        select request_hash, status, result_json, execution_id, runtime_generation_id, acquired_at
          from client_mutation_receipts
         where principal_id = ? and operation = ? and client_mutation_id = ?
      `)
    : database.sqlite.prepare(`
        select request_hash, status, result_json, null as execution_id, null as runtime_generation_id, null as acquired_at
          from client_mutation_receipts
         where principal_id = ? and operation = ? and client_mutation_id = ?
      `);
  const completeUnfencedStatement = database.sqlite.prepare(`
    update client_mutation_receipts
       set status = 'completed', result_json = ?, updated_at = ?
     where principal_id = ? and operation = ? and client_mutation_id = ?
       and request_hash = ? and status = 'pending'
  `);
  const completeFencedStatement = hasOwnershipColumns
    ? database.sqlite.prepare(`
        update client_mutation_receipts
           set status = 'completed', result_json = ?, updated_at = ?
         where principal_id = ? and operation = ? and client_mutation_id = ?
           and request_hash = ? and status = 'pending'
           and execution_id = ?
      `)
    : completeUnfencedStatement;
  const completeForExpectedOwnerStatement = hasOwnershipColumns
    ? database.sqlite.prepare(`
        update client_mutation_receipts
           set status = 'completed', result_json = ?, updated_at = ?
         where principal_id = ? and operation = ? and client_mutation_id = ?
           and request_hash = ? and status = 'pending'
           and ((execution_id is null and ? is null) or execution_id = ?)
           and ((runtime_generation_id is null and ? is null) or runtime_generation_id = ?)
      `)
    : completeUnfencedStatement;
  const abandonUnfencedStatement = database.sqlite.prepare(`
    delete from client_mutation_receipts
     where principal_id = ? and operation = ? and client_mutation_id = ?
       and request_hash = ? and status = 'pending'
  `);
  const abandonFencedStatement = hasOwnershipColumns
    ? database.sqlite.prepare(`
        delete from client_mutation_receipts
         where principal_id = ? and operation = ? and client_mutation_id = ?
           and request_hash = ? and status = 'pending'
           and execution_id = ?
      `)
    : abandonUnfencedStatement;
  const abandonForExpectedOwnerStatement = hasOwnershipColumns
    ? database.sqlite.prepare(`
        delete from client_mutation_receipts
         where principal_id = ? and operation = ? and client_mutation_id = ?
           and request_hash = ? and status = 'pending'
           and ((execution_id is null and ? is null) or execution_id = ?)
           and ((runtime_generation_id is null and ? is null) or runtime_generation_id = ?)
      `)
    : abandonUnfencedStatement;
  const takeoverStatement = hasOwnershipColumns
    ? database.sqlite.prepare(`
        update client_mutation_receipts
           set execution_id = ?, runtime_generation_id = ?, acquired_at = ?, updated_at = ?
         where principal_id = ? and operation = ? and client_mutation_id = ?
           and request_hash = ? and status = 'pending'
           and ((execution_id is null and ? is null) or execution_id = ?)
           and ((runtime_generation_id is null and ? is null) or runtime_generation_id = ?)
      `)
    : undefined;
  const deleteCompletedStatement = database.sqlite.prepare(`
    delete from client_mutation_receipts
     where rowid in (
       select rowid
         from client_mutation_receipts
        where status = 'completed' and updated_at < ?
        order by updated_at asc
        limit ?
     )
  `);
  const pendingStatement = database.sqlite.prepare(`
    select principal_id, operation, client_mutation_id, updated_at
      from client_mutation_receipts
     where status = 'pending'
     order by updated_at asc, principal_id asc, operation asc, client_mutation_id asc
     limit ?
  `);

  const beginTransaction = database.sqlite.transaction((input: {
    principalId: string;
    operation: string;
    clientMutationId: string;
    hash: string;
    executionId: string;
    now: string;
  }) => {
    const inserted = hasOwnershipColumns
      ? beginStatement.run(
          input.principalId,
          input.operation,
          input.clientMutationId,
          input.hash,
          input.executionId,
          runtimeGenerationId,
          input.now,
          input.now,
          input.now,
        )
      : beginStatement.run(
          input.principalId,
          input.operation,
          input.clientMutationId,
          input.hash,
          input.now,
          input.now,
        );
    const row = readStatement.get(input.principalId, input.operation, input.clientMutationId) as {
      request_hash: string;
      status: string;
      result_json?: string | null;
      execution_id?: string | null;
      runtime_generation_id?: string | null;
      acquired_at?: string | null;
    } | undefined;
    return { insertedChanges: inserted.changes, row };
  });

  function classifyPendingDisposition(row: {
    execution_id?: string | null;
    runtime_generation_id?: string | null;
  }): PendingReceiptDisposition {
    const ownerGen = row.runtime_generation_id ?? null;
    const ownerExec = row.execution_id ?? null;
    if (isInProcessExecutionAlive(ownerGen, ownerExec)) {
      return "executing";
    }
    if (ownerGen && options.isGenerationAlive?.(ownerGen) === true) {
      return "executing";
    }
    // Owner belongs to a dead/former runtime generation (or legacy unowned crash row).
    return "abandoned_owner";
  }

  return {
    runtimeGenerationId,
    begin(input) {
      if (!input.clientMutationId) return { kind: "disabled" };
      const hash = requestHash(input.operation, input.request);
      const now = new Date().toISOString();
      const executionId = `mexec_${randomUUID()}`;
      const { insertedChanges, row } = beginTransaction({
        principalId: input.principalId,
        operation: input.operation,
        clientMutationId: input.clientMutationId,
        hash,
        executionId,
        now,
      });
      if (!row || row.request_hash !== hash) return { kind: "conflict" };
      if (row.status === "completed") {
        try {
          return { kind: "replay", result: JSON.parse(row.result_json ?? "null") };
        } catch {
          return { kind: "conflict" };
        }
      }
      if (row.status !== "pending") return { kind: "conflict" };
      if (insertedChanges === 1) {
        registerInProcessExecution(runtimeGenerationId, executionId);
        return {
          kind: "new",
          ownership: {
            executionId,
            runtimeGenerationId,
            acquiredAt: now,
          },
        };
      }
      return {
        kind: "pending",
        disposition: classifyPendingDisposition(row),
        ownerExecutionId: row.execution_id ?? null,
        ownerRuntimeGenerationId: row.runtime_generation_id ?? null,
        acquiredAt: row.acquired_at ?? null,
      };
    },
    complete(input) {
      const hash = requestHash(input.operation, input.request);
      const now = new Date().toISOString();
      const serialized = JSON.stringify(input.result);
      if (typeof serialized !== "string") throw new Error("Mutation receipt result is not JSON-serializable.");
      const result = hasOwnershipColumns && input.executionId
        ? completeFencedStatement.run(serialized, now, input.principalId, input.operation, input.clientMutationId, hash, input.executionId)
        : completeUnfencedStatement.run(serialized, now, input.principalId, input.operation, input.clientMutationId, hash);
      if (input.executionId) unregisterInProcessExecution(runtimeGenerationId, input.executionId);
      if (result.changes !== 1) throw new Error("Mutation receipt could not be finalized; operation outcome is unknown.");
    },
    abandon(input) {
      const hash = requestHash(input.operation, input.request);
      const result = hasOwnershipColumns && input.executionId
        ? abandonFencedStatement.run(input.principalId, input.operation, input.clientMutationId, hash, input.executionId)
        : abandonUnfencedStatement.run(input.principalId, input.operation, input.clientMutationId, hash);
      if (input.executionId) unregisterInProcessExecution(runtimeGenerationId, input.executionId);
      if (result.changes !== 1) throw new Error("Mutation receipt could not be safely abandoned; operation outcome is unknown.");
    },
    releaseExecution(executionId) {
      unregisterInProcessExecution(runtimeGenerationId, executionId);
    },
    takeoverPending(input) {
      const hash = requestHash(input.operation, input.request);
      const expectedExec = input.expectedExecutionId ?? null;
      const expectedGen = input.expectedRuntimeGenerationId ?? null;
      // Never steal ownership from a still-live execution.
      if (isInProcessExecutionAlive(expectedGen, expectedExec)) return { acquired: false };
      if (expectedGen && options.isGenerationAlive?.(expectedGen) === true) return { acquired: false };
      const now = new Date().toISOString();
      const newExecutionId = `mexec_${randomUUID()}`;
      if (takeoverStatement) {
        const res = takeoverStatement.run(
          newExecutionId,
          runtimeGenerationId,
          now,
          now,
          input.principalId,
          input.operation,
          input.clientMutationId,
          hash,
          expectedExec,
          expectedExec,
          expectedGen,
          expectedGen,
        );
        if (res.changes !== 1) return { acquired: false };
        registerInProcessExecution(runtimeGenerationId, newExecutionId);
        return {
          acquired: true,
          ownership: {
            executionId: newExecutionId,
            runtimeGenerationId,
            acquiredAt: now,
          },
        };
      }
      // Fallback for legacy schema tables without ownership columns.
      const deleted = abandonUnfencedStatement.run(input.principalId, input.operation, input.clientMutationId, hash);
      if (deleted.changes !== 1) return { acquired: false };
      const inserted = beginStatement.run(input.principalId, input.operation, input.clientMutationId, hash, now, now);
      if (inserted.changes !== 1) return { acquired: false };
      registerInProcessExecution(runtimeGenerationId, newExecutionId);
      return {
        acquired: true,
        ownership: {
          executionId: newExecutionId,
          runtimeGenerationId,
          acquiredAt: now,
        },
      };
    },
    resolvePending(input) {
      const hash = requestHash(input.operation, input.request);
      const expectedExec = input.expectedExecutionId ?? null;
      const expectedGen = input.expectedRuntimeGenerationId ?? null;
      if (isInProcessExecutionAlive(expectedGen, expectedExec)) return false;
      if (expectedGen && options.isGenerationAlive?.(expectedGen) === true) return false;
      if (input.outcome === "abandon") {
        const result = hasOwnershipColumns && (input.expectedExecutionId !== undefined || input.expectedRuntimeGenerationId !== undefined)
          ? abandonForExpectedOwnerStatement.run(
              input.principalId,
              input.operation,
              input.clientMutationId,
              hash,
              expectedExec,
              expectedExec,
              expectedGen,
              expectedGen,
            )
          : abandonUnfencedStatement.run(input.principalId, input.operation, input.clientMutationId, hash);
        return result.changes === 1;
      }
      const now = new Date().toISOString();
      const serialized = JSON.stringify(input.result);
      if (typeof serialized !== "string") throw new Error("Mutation receipt result is not JSON-serializable.");
      const result = hasOwnershipColumns && (input.expectedExecutionId !== undefined || input.expectedRuntimeGenerationId !== undefined)
        ? completeForExpectedOwnerStatement.run(
            serialized,
            now,
            input.principalId,
            input.operation,
            input.clientMutationId,
            hash,
            expectedExec,
            expectedExec,
            expectedGen,
            expectedGen,
          )
        : completeUnfencedStatement.run(serialized, now, input.principalId, input.operation, input.clientMutationId, hash);
      return result.changes === 1;
    },
    reconcile(input = {}) {
      const retentionMs = input.retentionMs ?? 30 * 24 * 60 * 60 * 1000;
      const limit = Math.max(1, Math.min(500, Math.trunc(input.limit ?? 100)));
      if (!Number.isFinite(retentionMs) || retentionMs < 0) throw new Error("Mutation receipt retention must be a non-negative finite duration.");
      const cutoff = new Date((input.now?.getTime() ?? Date.now()) - retentionMs).toISOString();
      const deletedCompleted = Number(deleteCompletedStatement.run(cutoff, limit).changes);
      const rows = pendingStatement.all(limit + 1) as Array<{
        principal_id: string;
        operation: string;
        client_mutation_id: string;
        updated_at: string;
      }>;
      return {
        deletedCompleted,
        pendingSample: rows.slice(0, limit).map((row) => ({
          principalId: row.principal_id,
          operation: row.operation,
          clientMutationId: row.client_mutation_id,
          updatedAt: row.updated_at,
        })),
        pendingHasMore: rows.length > limit,
      };
    },
  };
}

export function mutationReceiptResult(decision: Exclude<MutationReceiptDecision, { kind: "disabled" | "new" }>): { content: Array<{ type: "text"; text: string }>; isError: true } {
  const text = decision.kind === "pending"
    ? decision.disposition === "executing"
      ? "This mutation is currently executing under an active owner. Wait for it to finish before retrying."
      : "This mutation is already in progress or its prior outcome is unknown. Reconcile authoritative state before retrying."
    : decision.kind === "conflict"
      ? "This client mutation ID was already used with different request content."
      : "Stored mutation result could not be replayed.";
  return { content: [{ type: "text", text }], isError: true };
}

export async function runWithMutationReceipt<T>(input: {
  store?: MutationReceiptStore;
  principalId: string;
  operation: string;
  clientMutationId?: string;
  request: unknown;
  reconcilePending?: () => Promise<PendingReceiptReconciliation<T>> | PendingReceiptReconciliation<T>;
  execute: () => Promise<T> | T;
}): Promise<T> {
  if (!input.store || !input.clientMutationId) return unmarkRetryableMutationValidationResult(await input.execute());
  let decision = input.store.begin(input);
  if (decision.kind === "disabled") return input.execute();
  if (decision.kind === "replay") return decision.result as T;

  let ownedExecution: MutationExecutionOwnership | undefined = decision.kind === "new" ? decision.ownership : undefined;

  if (decision.kind === "pending") {
    // CRITICAL CONCURRENCY FENCE: NEVER abandon, take over, or reconcile a
    // receipt whose owner execution is still alive and running!
    if (decision.disposition === "executing" || !input.reconcilePending) {
      return mutationReceiptResult(decision) as T;
    }
    const priorExec = decision.ownerExecutionId ?? null;
    const priorGen = decision.ownerRuntimeGenerationId ?? null;

    let reconciled: PendingReceiptReconciliation<T>;
    try {
      reconciled = await input.reconcilePending();
    } catch {
      reconciled = { kind: "uncertain" };
    }
    if (reconciled.kind === "completed" || reconciled.kind === "stale") {
      const finalized = input.store.resolvePending({
        principalId: input.principalId,
        operation: input.operation,
        clientMutationId: input.clientMutationId,
        request: input.request,
        expectedExecutionId: priorExec,
        expectedRuntimeGenerationId: priorGen,
        outcome: "complete",
        result: reconciled.result,
      });
      if (!finalized) {
        const reread = input.store.begin(input);
        if (reread.kind === "replay") return reread.result as T;
      }
      return unmarkRetryableMutationValidationResult(reconciled.result);
    }
    if (reconciled.kind === "conflict") {
      const conflictResult = {
        content: [{ type: "text", text: reconciled.message }],
        isError: true,
      } as T;
      input.store.resolvePending({
        principalId: input.principalId,
        operation: input.operation,
        clientMutationId: input.clientMutationId,
        request: input.request,
        expectedExecutionId: priorExec,
        expectedRuntimeGenerationId: priorGen,
        outcome: "complete",
        result: conflictResult,
      });
      return conflictResult;
    }
    if (reconciled.kind === "retry") {
      const takeover = input.store.takeoverPending({
        principalId: input.principalId,
        operation: input.operation,
        clientMutationId: input.clientMutationId,
        request: input.request,
        expectedExecutionId: priorExec,
        expectedRuntimeGenerationId: priorGen,
      });
      if (!takeover.acquired) {
        const reread = input.store.begin(input);
        if (reread.kind === "replay") return reread.result as T;
        return mutationReceiptResult({ kind: "pending", disposition: "executing" }) as T;
      }
      ownedExecution = takeover.ownership;
    } else {
      return mutationReceiptResult(decision) as T;
    }
  } else if (decision.kind !== "new") {
    return mutationReceiptResult(decision) as T;
  }

  let result: T;
  try {
    try {
      result = await input.execute();
    } catch (error) {
      result = {
        content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      } as T;
    }
    if (isRetryableMutationValidationResult(result)) {
      try {
        input.store.abandon({
          principalId: input.principalId,
          operation: input.operation,
          clientMutationId: input.clientMutationId,
          request: input.request,
          executionId: ownedExecution?.executionId,
        });
      } catch {
        return {
          content: [{ type: "text", text: "Validation failed, but its pending mutation receipt could not be safely released. Reconcile authoritative state before retrying." }],
          isError: true,
        } as T;
      }
      return unmarkRetryableMutationValidationResult(result);
    }
    try {
      input.store.complete({
        principalId: input.principalId,
        operation: input.operation,
        clientMutationId: input.clientMutationId,
        request: input.request,
        result,
        executionId: ownedExecution?.executionId,
      });
    } catch {
      return {
        content: [{ type: "text", text: "Mutation committed, but its durable receipt could not be finalized. Reconcile authoritative state before retrying." }],
        isError: true,
      } as T;
    }
    return unmarkRetryableMutationValidationResult(result);
  } finally {
    if (ownedExecution) {
      input.store.releaseExecution?.(ownedExecution.executionId);
    }
  }
}

export function mutationPrincipalId(principalId: string | undefined, role: string | undefined): string {
  return principalId?.trim() || `role:${role ?? "anonymous"}`;
}

export function mutationReceiptKey(input: { principalId: string; operation: string; clientMutationId: string }): string {
  return receiptKey(input);
}
