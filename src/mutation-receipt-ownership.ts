/**
 * Mutation execution ownership & runtime-generation liveness classification.
 *
 * Reuses Kontrol's canonical `runtime.lock` (`src/runtime-lock.ts`) instead of
 * introducing a second locking mechanism. Distinguishes:
 *   - "alive":      execution is demonstrably live in-process or owned by the
 *                   active live runtime-lock generation -> DENY takeover
 *   - "terminated": owner belongs to a dead/superseded runtime generation ->
 *                   PERMIT authorized reconciliation/takeover
 *   - "ambiguous":  generation ownership cannot be safely determined ->
 *                   PRESERVE fence
 */
import { isRuntimeLockLive, readRuntimeLock } from "./runtime-lock.js";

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

export type GenerationLivenessStatus = "alive" | "terminated" | "ambiguous";

export type GenerationLivenessEvaluator = (runtimeGenerationId: string) => GenerationLivenessStatus | boolean;

/**
 * Process-wide registry of currently executing mutation IDs keyed by runtime
 * generation. Shared across multiple SQLite handles in the same OS process so a
 * second connection can NEVER misclassify a live in-flight execution as an
 * abandoned crash receipt. Cleared automatically on OS process death.
 */
const LIVE_IN_PROCESS_EXECUTIONS = new Map<string, Set<string>>();

export function registerInProcessExecution(runtimeGenerationId: string, executionId: string): void {
  let set = LIVE_IN_PROCESS_EXECUTIONS.get(runtimeGenerationId);
  if (!set) {
    set = new Set<string>();
    LIVE_IN_PROCESS_EXECUTIONS.set(runtimeGenerationId, set);
  }
  set.add(executionId);
}

export function unregisterInProcessExecution(runtimeGenerationId: string, executionId: string): void {
  const set = LIVE_IN_PROCESS_EXECUTIONS.get(runtimeGenerationId);
  if (!set) return;
  set.delete(executionId);
  if (set.size === 0) LIVE_IN_PROCESS_EXECUTIONS.delete(runtimeGenerationId);
}

export function isInProcessExecutionAlive(
  runtimeGenerationId: string | null | undefined,
  executionId: string | null | undefined,
): boolean {
  if (!runtimeGenerationId || !executionId) return false;
  return LIVE_IN_PROCESS_EXECUTIONS.get(runtimeGenerationId)?.has(executionId) === true;
}

export function evaluateGenerationLiveness(
  ownerGenerationId: string | null | undefined,
  ownerExecutionId: string | null | undefined,
  currentGenerationId: string,
  evaluator?: GenerationLivenessEvaluator,
): GenerationLivenessStatus {
  // 1. Live in-process execution is ALWAYS demonstrably alive across all connections.
  if (isInProcessExecutionAlive(ownerGenerationId, ownerExecutionId)) {
    return "alive";
  }
  // 2. Legacy unowned rows (no generation ID recorded) cannot be live in-process.
  if (!ownerGenerationId) {
    return "terminated";
  }
  // 3. Same generation as this process, but NOT in LIVE_IN_PROCESS_EXECUTIONS:
  //    if no external evaluator claims it's alive, the execution already exited without finalizing.
  if (ownerGenerationId === currentGenerationId && !evaluator) {
    return "terminated";
  }
  // 4. External/runtime-lock generation liveness authority.
  if (evaluator) {
    const verdict = evaluator(ownerGenerationId);
    if (verdict === true || verdict === "alive") return "alive";
    if (verdict === false || verdict === "terminated") return "terminated";
    return "ambiguous";
  }
  // 5. Different generation ID without an external liveness evaluator:
  //    under single-generation exclusivity (same-process stores without runtime lock),
  //    treat dead foreign generation as terminated only when not live in-process.
  return "terminated";
}

export function classifyPendingReceiptDisposition(
  ownerGenerationId: string | null | undefined,
  ownerExecutionId: string | null | undefined,
  currentGenerationId: string,
  evaluator?: GenerationLivenessEvaluator,
): PendingReceiptDisposition {
  const liveness = evaluateGenerationLiveness(
    ownerGenerationId,
    ownerExecutionId,
    currentGenerationId,
    evaluator,
  );
  if (liveness === "alive") return "executing";
  if (liveness === "ambiguous") return "outcome_uncertain";
  return "abandoned_owner";
}

/**
 * Canonical production runtime-generation liveness evaluator backed by
 * Kontrol's `runtime.lock` (`src/runtime-lock.ts`).
 *
 * Rules:
 *  - If `runtime.lock` is live and belongs to `ownerGenerationId` -> "alive"
 *  - If `runtime.lock` is live and belongs to THIS `currentGenerationId`
 *    (exclusively proving THIS generation owns the state dir) -> any OTHER
 *    generation ID is demonstrably superseded -> "terminated"
 *  - If `runtime.lock` is missing (e.g. test/embedded server without lock) ->
 *    only the current generation is known; foreign generation liveness is
 *    "ambiguous" unless explicitly proven dead, preserving the fence!
 *  - If `runtime.lock` is corrupt/unreadable or held by an unrelated live
 *    third generation -> "ambiguous" (preserve fence!)
 */
export function createRuntimeLockGenerationLiveness(
  stateDir: string,
  currentGenerationId: string,
): GenerationLivenessEvaluator {
  return (ownerGenerationId: string): GenerationLivenessStatus => {
    if (ownerGenerationId === currentGenerationId) {
      return "terminated";
    }
    try {
      const lock = readRuntimeLock(stateDir);
      if (!lock) {
        return "ambiguous";
      }
      const lockLive = isRuntimeLockLive(lock);
      if (!lockLive) {
        // Stale lock on disk whose launcher PID is dead: if it matches the owner, owner is demonstrably terminated.
        return lock.generationId === ownerGenerationId ? "terminated" : "ambiguous";
      }
      if (lock.generationId === ownerGenerationId) {
        return "alive";
      }
      if (lock.generationId === currentGenerationId) {
        // Canonical runtime.lock exclusivity proves THIS generation is the sole
        // live serving generation for this state directory; any prior generation
        // has already exited before lock handoff.
        return "terminated";
      }
      // Another unrelated live generation holds the lock -> ambiguous, preserve fence!
      return "ambiguous";
    } catch {
      return "ambiguous";
    }
  };
}
