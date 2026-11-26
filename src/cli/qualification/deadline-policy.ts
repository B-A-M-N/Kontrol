/**
 * Shared Qualification Deadline Policy (K-148-009).
 *
 * Replaces fragmented hardcoded timeouts across `federation.ts`,
 * `native-surface.ts`, `reviewed-task.ts`, and `cancellation.ts` with one
 * explicit budget contract separating admission, execution, inactivity,
 * review, cancellation, and a bounded absolute deadline.
 */
import { performance } from "node:perf_hooks";
import { flagValue } from "./context.js";

export type QualificationBudgetPhase =
  | "admission"
  | "execution"
  | "inactivity"
  | "review"
  | "cancellation"
  | "cleanup";

export interface QualificationDeadlinePolicy {
  readonly admissionMs: number;
  readonly executionMs: number;
  readonly inactivityMs: number;
  readonly reviewMs: number;
  readonly cancellationMs: number;
  readonly cleanupMs: number;
  readonly absoluteDeadlineMs: number;
}

export interface QualificationRunBudget {
  readonly policy: QualificationDeadlinePolicy;
  readonly startedAtMonotonicMs: number;
  readonly absoluteDeadlineMonotonicMs: number;
  nowMs(): number;
  elapsedMs(): number;
  remainingMs(): number;
  phaseDeadlineMs(phase: QualificationBudgetPhase): number;
  callTimeoutMs(maxMs?: number): number;
  /** Bounded allowance reserved to reconcile/cancel admitted work. */
  reserveCleanupMs(): number;
  assertNotExpired(phase: QualificationBudgetPhase): void;
  snapshot(): {
    policy: QualificationDeadlinePolicy;
    elapsedMs: number;
    remainingMs: number;
  };
}

export function createQualificationRunBudget(
  policy: QualificationDeadlinePolicy,
  nowFn: () => number = () => performance.now(),
): QualificationRunBudget {
  const startedAtMonotonicMs = nowFn();
  const absoluteDeadlineMonotonicMs = startedAtMonotonicMs + policy.absoluteDeadlineMs;
  const remainingMs = () => Math.max(0, Math.floor(absoluteDeadlineMonotonicMs - nowFn()));
  return {
    policy,
    startedAtMonotonicMs,
    absoluteDeadlineMonotonicMs,
    nowMs: () => nowFn(),
    elapsedMs: () => Math.max(0, Math.round(nowFn() - startedAtMonotonicMs)),
    remainingMs,
    phaseDeadlineMs(phase: QualificationBudgetPhase): number {
      const phaseBudgetMs = policy[`${phase}Ms`];
      return Math.min(absoluteDeadlineMonotonicMs, nowFn() + phaseBudgetMs);
    },
    callTimeoutMs(maxMs = 60_000): number {
      const rem = remainingMs();
      if (rem <= 0) return 1;
      return Math.max(1, Math.min(maxMs, rem));
    },
    reserveCleanupMs(): number {
      return Math.max(1, Math.min(policy.cleanupMs, remainingMs()));
    },
    assertNotExpired(phase: QualificationBudgetPhase): void {
      if (remainingMs() <= 0) {
        throw new Error(
          `Qualification absolute deadline (${policy.absoluteDeadlineMs}ms) exhausted during ${phase} phase`,
        );
      }
    },
    snapshot() {
      return {
        policy,
        elapsedMs: Math.max(0, Math.round(nowFn() - startedAtMonotonicMs)),
        remainingMs: remainingMs(),
      };
    },
  };
}

const DEFAULT_ADMISSION_MS = 60_000;
const DEFAULT_EXECUTION_MS = 900_000;
const DEFAULT_INACTIVITY_MS = 600_000;
const DEFAULT_REVIEW_MS = 600_000;
const DEFAULT_CANCELLATION_MS = 120_000;
const DEFAULT_CLEANUP_MS = 30_000;
const DEFAULT_ABSOLUTE_DEADLINE_MS = 1_800_000;

function parseBoundedMs(raw: string | undefined, fallback: number, minMs: number, maxMs: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < minMs) return fallback;
  return Math.min(maxMs, Math.round(parsed));
}

export function resolveQualificationDeadlinePolicy(
  args: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): QualificationDeadlinePolicy {
  const executionMs = parseBoundedMs(
    flagValue(args, "--timeout-ms") ?? env.KONTROL_QUALIFY_EXECUTION_TIMEOUT_MS,
    DEFAULT_EXECUTION_MS,
    10_000,
    3_600_000,
  );
  const reviewMs = parseBoundedMs(
    flagValue(args, "--settlement-timeout-ms") ?? env.KONTROL_QUALIFY_REVIEW_TIMEOUT_MS,
    DEFAULT_REVIEW_MS,
    10_000,
    3_600_000,
  );
  const inactivityMs = parseBoundedMs(
    flagValue(args, "--inactivity-ms") ?? env.KONTROL_QUALIFY_INACTIVITY_TIMEOUT_MS,
    Math.min(executionMs, DEFAULT_INACTIVITY_MS),
    10_000,
    executionMs,
  );
  const cancellationMs = parseBoundedMs(
    flagValue(args, "--cancel-timeout-ms") ?? env.KONTROL_QUALIFY_CANCELLATION_TIMEOUT_MS,
    DEFAULT_CANCELLATION_MS,
    10_000,
    600_000,
  );
  const admissionMs = parseBoundedMs(
    env.KONTROL_QUALIFY_ADMISSION_TIMEOUT_MS,
    DEFAULT_ADMISSION_MS,
    5_000,
    300_000,
  );
  const cleanupMs = parseBoundedMs(
    env.KONTROL_QUALIFY_CLEANUP_TIMEOUT_MS,
    DEFAULT_CLEANUP_MS,
    5_000,
    300_000,
  );
  const absoluteDeadlineMs = Math.max(
    executionMs + reviewMs + cleanupMs,
    parseBoundedMs(
      flagValue(args, "--absolute-timeout-ms") ?? env.KONTROL_QUALIFY_ABSOLUTE_TIMEOUT_MS,
      DEFAULT_ABSOLUTE_DEADLINE_MS,
      executionMs,
      7_200_000,
    ),
  );
  return {
    admissionMs,
    executionMs,
    inactivityMs,
    reviewMs,
    cancellationMs,
    cleanupMs,
    absoluteDeadlineMs,
  };
}
