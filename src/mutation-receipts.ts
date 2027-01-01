/**
 * Durable SQLite mutation-receipt persistence and ownership-fenced CAS store.
 *
 * Execution ownership and liveness live in `src/mutation-receipt-ownership.ts`;
 * execution lifecycle orchestration lives in `src/mutation-receipt-runner.ts`.
 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseHandle } from "./db/client.js";
import {
  classifyPendingReceiptDisposition,
  evaluateGenerationLiveness,
  registerInProcessExecution,
  unregisterInProcessExecution,
  type GenerationLivenessEvaluator,
  type MutationExecutionOwnership,
  type PendingReceiptDisposition,
} from "./mutation-receipt-ownership.js";

export {
  createRuntimeLockGenerationLiveness,
  type GenerationLivenessEvaluator,
  type GenerationLivenessStatus,
  type MutationExecutionOwnership,
  type PendingReceiptDisposition,
} from "./mutation-receipt-ownership.js";
export {
  mutationReceiptResult,
  retryableMutationValidationResult,
  runWithMutationReceipt,
  type PendingReceiptReconciliation,
} from "./mutation-receipt-runner.js";

export interface MutationReceiptStoreOptions {
  /** Durable runtime generation identifier (e.g. ServerConfig.launchGenerationId). */
  runtimeGenerationId?: string;
  /** External liveness evaluator for another runtime generation ID (e.g. runtime.lock). */
  isGenerationAlive?: GenerationLivenessEvaluator;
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
  /** Release process-local in-flight execution tracking for an owned executionId
   * without mutating the durable SQLite row. */
  releaseExecution?(executionId: string): void;
  /** Atomically take over an abandoned pending receipt (CAS on prior executionId
   * and runtimeGenerationId) and issue fresh execution ownership. */
  takeoverPending(input: {
    principalId: string;
    operation: string;
    clientMutationId: string;
    request: unknown;
    expectedExecutionId?: string | null;
    expectedRuntimeGenerationId?: string | null;
  }): { acquired: true; ownership: MutationExecutionOwnership } | { acquired: false };
  /** Resolve a previously pending mutation receipt after crash reconciliation
   * has inspected durable authoritative state. */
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
  reconcile(input?: { retentionMs?: number; limit?: number; now?: Date }): MutationReceiptMaintenance;
}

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
  const completeLegacyStatement = database.sqlite.prepare(`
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
    : completeLegacyStatement;
  const completeForExpectedOwnerStatement = hasOwnershipColumns
    ? database.sqlite.prepare(`
        update client_mutation_receipts
           set status = 'completed', result_json = ?, updated_at = ?
         where principal_id = ? and operation = ? and client_mutation_id = ?
           and request_hash = ? and status = 'pending'
           and ((execution_id is null and ? is null) or execution_id = ?)
           and ((runtime_generation_id is null and ? is null) or runtime_generation_id = ?)
      `)
    : completeLegacyStatement;
  const abandonLegacyStatement = database.sqlite.prepare(`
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
    : abandonLegacyStatement;
  const abandonForExpectedOwnerStatement = hasOwnershipColumns
    ? database.sqlite.prepare(`
        delete from client_mutation_receipts
         where principal_id = ? and operation = ? and client_mutation_id = ?
           and request_hash = ? and status = 'pending'
           and ((execution_id is null and ? is null) or execution_id = ?)
           and ((runtime_generation_id is null and ? is null) or runtime_generation_id = ?)
      `)
    : abandonLegacyStatement;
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
          ownership: { executionId, runtimeGenerationId, acquiredAt: now },
        };
      }
      return {
        kind: "pending",
        disposition: classifyPendingReceiptDisposition(
          row.runtime_generation_id ?? null,
          row.execution_id ?? null,
          runtimeGenerationId,
          options.isGenerationAlive,
        ),
        ownerExecutionId: row.execution_id ?? null,
        ownerRuntimeGenerationId: row.runtime_generation_id ?? null,
        acquiredAt: row.acquired_at ?? null,
      };
    },
    complete(input) {
      const hash = requestHash(input.operation, input.request);
      const now = new Date().toISOString();
      const serialized = JSON.stringify(sanitizeReceiptResult(input.result));
      if (typeof serialized !== "string") throw new Error("Mutation receipt result is not JSON-serializable.");
      if (hasOwnershipColumns && !input.executionId) {
        throw new Error("Mutation receipt finalization requires the acquired executionId ownership token.");
      }
      const result = hasOwnershipColumns
        ? completeFencedStatement.run(serialized, now, input.principalId, input.operation, input.clientMutationId, hash, input.executionId!)
        : completeLegacyStatement.run(serialized, now, input.principalId, input.operation, input.clientMutationId, hash);
      if (input.executionId) unregisterInProcessExecution(runtimeGenerationId, input.executionId);
      if (result.changes !== 1) throw new Error("Mutation receipt could not be finalized; operation outcome is unknown.");
    },
    abandon(input) {
      const hash = requestHash(input.operation, input.request);
      if (hasOwnershipColumns && !input.executionId) {
        throw new Error("Mutation receipt abandonment requires the acquired executionId ownership token.");
      }
      const result = hasOwnershipColumns
        ? abandonFencedStatement.run(input.principalId, input.operation, input.clientMutationId, hash, input.executionId!)
        : abandonLegacyStatement.run(input.principalId, input.operation, input.clientMutationId, hash);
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
      const liveness = evaluateGenerationLiveness(expectedGen, expectedExec, runtimeGenerationId, options.isGenerationAlive);
      if (liveness !== "terminated") return { acquired: false };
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
          ownership: { executionId: newExecutionId, runtimeGenerationId, acquiredAt: now },
        };
      }
      const deleted = abandonLegacyStatement.run(input.principalId, input.operation, input.clientMutationId, hash);
      if (deleted.changes !== 1) return { acquired: false };
      const inserted = beginStatement.run(input.principalId, input.operation, input.clientMutationId, hash, now, now);
      if (inserted.changes !== 1) return { acquired: false };
      registerInProcessExecution(runtimeGenerationId, newExecutionId);
      return {
        acquired: true,
        ownership: { executionId: newExecutionId, runtimeGenerationId, acquiredAt: now },
      };
    },
    resolvePending(input) {
      const hash = requestHash(input.operation, input.request);
      const expectedExec = input.expectedExecutionId ?? null;
      const expectedGen = input.expectedRuntimeGenerationId ?? null;
      const liveness = evaluateGenerationLiveness(expectedGen, expectedExec, runtimeGenerationId, options.isGenerationAlive);
      if (liveness !== "terminated") return false;
      if (input.outcome === "abandon") {
        const result = hasOwnershipColumns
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
          : abandonLegacyStatement.run(input.principalId, input.operation, input.clientMutationId, hash);
        return result.changes === 1;
      }
      const now = new Date().toISOString();
      const serialized = JSON.stringify(sanitizeReceiptResult(input.result));
      if (typeof serialized !== "string") throw new Error("Mutation receipt result is not JSON-serializable.");
      const result = hasOwnershipColumns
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
        : completeLegacyStatement.run(serialized, now, input.principalId, input.operation, input.clientMutationId, hash);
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

const SECRET_VALUE_PATTERN = /(?:korig_|ktrf_|kxch_)/;
const SECRET_KEY_PATTERN = /(?:token|secret|credential|exchange_?handle|exchange_?code|invitation_?token|resume_?token)/i;
const ALLOWED_PUBLIC_META_KEYS = new Set<string>(["ui", "kontrol"]);

/**
 * Strict allowlist/redaction sanitizer for durable `mutation_receipts` payloads
 * (Corrective Review 95884e88, Item 5):
 * - Strips ALL secret-bearing `_meta` envelopes (`hostOriginCredential`,
 *   `hostTransferInvitation`, `hostCredentialExchange`, etc.) by keeping ONLY
 *   explicitly allowlisted non-secret `_meta` keys.
 * - Recursively drops any key matching secret/token/credential/exchange patterns
 *   and redacts any string value carrying a Kontrol origin/transfer/exchange prefix
 *   (`korig_`, `ktrf_`, `kxch_`) so plaintext host credentials NEVER enter SQLite
 *   receipts, replays, diagnostics, events, or UI projections.
 */
function sanitizeReceiptResult(value: unknown, isRoot = true): unknown {
  if (typeof value === "string") {
    return SECRET_VALUE_PATTERN.test(value) ? "[redacted_host_credential]" : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeReceiptResult(item, false));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isRoot && key === "_meta" && entry && typeof entry === "object" && !Array.isArray(entry)) {
      const publicMeta: Record<string, unknown> = {};
      for (const [mKey, mVal] of Object.entries(entry as Record<string, unknown>)) {
        if (!ALLOWED_PUBLIC_META_KEYS.has(mKey)) continue;
        publicMeta[mKey] = sanitizeReceiptResult(mVal, false);
      }
      if (Object.keys(publicMeta).length > 0) {
        out._meta = publicMeta;
      }
      continue;
    }
    if (
      key === "hostOriginCredential"
      || key === "hostTransferInvitation"
      || key === "hostCredentialExchange"
      || SECRET_KEY_PATTERN.test(key)
    ) {
      continue;
    }
    out[key] = sanitizeReceiptResult(entry, false);
  }
  return out;
}

export function mutationPrincipalId(principalId: string | undefined, role: string | undefined): string {
  return principalId?.trim() || `role:${role ?? "anonymous"}`;
}

export function mutationReceiptKey(input: { principalId: string; operation: string; clientMutationId: string }): string {
  return receiptKey(input);
}
