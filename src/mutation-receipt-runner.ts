/**
 * Idempotent mutation execution lifecycle runner backed by `MutationReceiptStore`.
 *
 * Enforces strict execution ownership:
 *  - Never reconciles, abandons, or takes over a `pending` receipt whose owner
 *    is `executing` or `outcome_uncertain` (ambiguous liveness).
 *  - Finalizes (`complete`) and rolls back pre-commit validation rejections
 *    (`abandon`) strictly fenced by the exact acquired `executionId`.
 */
import type { MutationExecutionOwnership } from "./mutation-receipt-ownership.js";
import type { MutationReceiptDecision, MutationReceiptStore } from "./mutation-receipts.js";

export type PendingReceiptReconciliation<T> =
  | { kind: "completed"; result: T }
  | { kind: "stale"; result: T }
  | { kind: "conflict"; message: string }
  | { kind: "retry" }
  | { kind: "uncertain" };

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

export function mutationReceiptResult(
  decision: Exclude<MutationReceiptDecision, { kind: "disabled" | "new" }>,
): { content: Array<{ type: "text"; text: string }>; isError: true } {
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
  const decision = input.store.begin(input);
  if (decision.kind === "disabled") return input.execute();
  if (decision.kind === "replay") return decision.result as T;

  let ownedExecution: MutationExecutionOwnership | undefined = decision.kind === "new" ? decision.ownership : undefined;

  if (decision.kind === "pending") {
    // CRITICAL CONCURRENCY & AMBIGUITY FENCE: NEVER abandon, take over, or
    // reconcile a receipt whose owner execution is still alive OR whose
    // runtime-generation liveness is ambiguous (`outcome_uncertain`).
    if (decision.disposition !== "abandoned_owner" || !input.reconcilePending) {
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
