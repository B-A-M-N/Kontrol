/**
 * Transactional Root-Level Delegation Budget & Deadline Authority (F-027, Section 14).
 *
 * Enforces root-bounded invariants inside the admission transaction:
 * - `maxDepth`
 * - `maxSubtasks` (total descendants under `rootWorkSessionId`)
 * - `maxConcurrentSubtasks` (active non-terminal descendants under `rootWorkSessionId`)
 * - `rootDeadlineAt` (absolute root-tree deadline; child runtime & lease cannot exceed it)
 * - `maxTaskRuntimeMs` (per-task runtime cap)
 * - Non-weakening `completionPolicy` (`webui_approval_required` parent cannot yield `agent_completion`)
 */
import type { DatabaseHandle } from "../db/client.js";
import { requiresReviewerApproval, type CompletionPolicy } from "../work-sessions/types.js";
import {
  DEFAULT_DELEGATION_BUDGET,
  ParticipantError,
  type DelegationBudget,
} from "./types.js";

const ACTIVE_CONCURRENT_EXCLUDED = "'approved', 'rejected', 'cancelled', 'failed', 'failed_protocol'";

export function parseDelegationBudget(
  raw: string | null | undefined,
  runtimeMs?: number | null,
  maxConcurrent?: number | null,
): DelegationBudget {
  const fallback = { ...DEFAULT_DELEGATION_BUDGET };
  const resolvedConcurrent = typeof maxConcurrent === "number" && Number.isInteger(maxConcurrent) && maxConcurrent >= 1
    ? maxConcurrent
    : fallback.maxConcurrentSubtasks!;
  if (!raw) {
    return {
      ...fallback,
      maxConcurrentSubtasks: resolvedConcurrent,
      ...(typeof runtimeMs === "number" && runtimeMs > 0 ? { maxRuntimeMs: runtimeMs } : {}),
    };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<DelegationBudget>;
    return {
      maxDepth: Number.isInteger(parsed.maxDepth) && parsed.maxDepth! >= 0 ? parsed.maxDepth! : fallback.maxDepth,
      maxSubtasks: Number.isInteger(parsed.maxSubtasks) && parsed.maxSubtasks! >= 0 ? parsed.maxSubtasks! : fallback.maxSubtasks,
      maxConcurrentSubtasks: Number.isInteger(parsed.maxConcurrentSubtasks) && parsed.maxConcurrentSubtasks! >= 1
        ? parsed.maxConcurrentSubtasks!
        : resolvedConcurrent,
      maxRuntimeMs: typeof parsed.maxRuntimeMs === "number" && parsed.maxRuntimeMs > 0
        ? parsed.maxRuntimeMs
        : (typeof runtimeMs === "number" && runtimeMs > 0 ? runtimeMs : fallback.maxRuntimeMs),
    };
  } catch {
    return { ...fallback, maxConcurrentSubtasks: resolvedConcurrent };
  }
}

export interface EnforceDelegationBudgetInput {
  db: DatabaseHandle;
  parentWorkSessionId: string;
  rootWorkSessionId: string;
  parentDepth: number;
  parentCompletionPolicy: string;
  parentBudgetJson?: string | null;
  parentRuntimeBudgetMs?: number | null;
  parentRootDeadlineAt?: string | null;
  parentMaxConcurrentSubtasks?: number | null;
  requestedCompletionPolicy?: CompletionPolicy;
  requestedBudget?: Partial<DelegationBudget>;
  requestedRootDeadlineAt?: string;
  nowMs?: number;
}

export interface EnforcedDelegationBudget {
  nextDepth: number;
  completionPolicy: CompletionPolicy;
  childBudget: DelegationBudget;
  childRuntimeMs: number;
  rootDeadlineAt: string;
  effectiveDeadlineAt: string;
  maxConcurrentSubtasks: number;
}

/**
 * Must run inside the caller's admission SQLite transaction so concurrent
 * subtask admissions cannot race past `maxSubtasks` or `maxConcurrentSubtasks`.
 */
export function enforceDelegationBudgetTransactional(
  input: EnforceDelegationBudgetInput,
): EnforcedDelegationBudget {
  const nowMs = input.nowMs ?? Date.now();
  const rootRow = input.rootWorkSessionId !== input.parentWorkSessionId
    ? input.db.sqlite.prepare(`
        select delegation_budget_json as delegationBudgetJson,
               delegation_runtime_budget_ms as delegationRuntimeBudgetMs,
               root_deadline_at as rootDeadlineAt,
               max_concurrent_subtasks as maxConcurrentSubtasks
          from work_sessions
         where id = ?
         limit 1
      `).get(input.rootWorkSessionId) as {
        delegationBudgetJson?: string | null;
        delegationRuntimeBudgetMs?: number | null;
        rootDeadlineAt?: string | null;
        maxConcurrentSubtasks?: number | null;
      } | undefined
    : undefined;

  const parentBudget = parseDelegationBudget(
    input.parentBudgetJson,
    input.parentRuntimeBudgetMs,
    input.parentMaxConcurrentSubtasks,
  );
  const rootBudget = rootRow
    ? parseDelegationBudget(
        rootRow.delegationBudgetJson,
        rootRow.delegationRuntimeBudgetMs,
        rootRow.maxConcurrentSubtasks,
      )
    : parentBudget;

  const effectiveMaxDepth = Math.min(parentBudget.maxDepth, rootBudget.maxDepth);
  const effectiveMaxSubtasks = Math.min(parentBudget.maxSubtasks, rootBudget.maxSubtasks);
  const effectiveMaxConcurrent = Math.min(
    parentBudget.maxConcurrentSubtasks ?? DEFAULT_DELEGATION_BUDGET.maxConcurrentSubtasks!,
    rootBudget.maxConcurrentSubtasks ?? DEFAULT_DELEGATION_BUDGET.maxConcurrentSubtasks!,
  );

  const nextDepth = input.parentDepth + 1;
  if (nextDepth > effectiveMaxDepth) {
    throw new ParticipantError(
      `Delegation depth ceiling exceeded (${nextDepth} > maxDepth=${effectiveMaxDepth}).`,
      "delegation_budget_exceeded",
      409,
    );
  }

  // Count ALL descendants under rootWorkSessionId so tree fan-out cannot multiply budget.
  const rootDescendants = input.db.sqlite.prepare(
    "select count(*) as count from work_sessions where root_work_session_id = ? and id != ?",
  ).get(input.rootWorkSessionId, input.rootWorkSessionId) as { count: number };
  const directChildren = input.db.sqlite.prepare(
    "select count(*) as count from work_sessions where parent_work_session_id = ?",
  ).get(input.parentWorkSessionId) as { count: number };
  const totalCount = Math.max(rootDescendants.count, directChildren.count);
  if (totalCount >= effectiveMaxSubtasks) {
    throw new ParticipantError(
      `Root delegation subtask budget exceeded (${totalCount}/${effectiveMaxSubtasks}).`,
      "delegation_budget_exceeded",
      409,
    );
  }

  // F-027: Enforce root-level maxConcurrentSubtasks over non-terminal descendants!
  const activeRootDescendants = input.db.sqlite.prepare(`
    select count(*) as count
      from work_sessions
     where root_work_session_id = ?
       and id != ?
       and status not in (${ACTIVE_CONCURRENT_EXCLUDED})
  `).get(input.rootWorkSessionId, input.rootWorkSessionId) as { count: number };
  const activeDirectChildren = input.db.sqlite.prepare(`
    select count(*) as count
      from work_sessions
     where parent_work_session_id = ?
       and status not in (${ACTIVE_CONCURRENT_EXCLUDED})
  `).get(input.parentWorkSessionId) as { count: number };
  const activeCount = Math.max(activeRootDescendants.count, activeDirectChildren.count);
  const targetConcurrentCap = input.requestedBudget?.maxConcurrentSubtasks !== undefined
    ? Math.max(1, Math.min(effectiveMaxConcurrent, input.requestedBudget.maxConcurrentSubtasks))
    : effectiveMaxConcurrent;
  if (activeCount >= effectiveMaxConcurrent) {
    throw new ParticipantError(
      `Root delegation concurrent subtask cap exceeded (${activeCount}/${effectiveMaxConcurrent} active).`,
      "delegation_budget_exceeded",
      409,
    );
  }

  // Non-weakening completionPolicy invariant.
  const parentRequiresApproval = requiresReviewerApproval(input.parentCompletionPolicy);
  const completionPolicy: CompletionPolicy =
    parentRequiresApproval
      ? (input.parentCompletionPolicy === "webui_approval_required" ? "webui_approval_required" : "reviewer_approval_required")
      : (input.requestedCompletionPolicy ?? "reviewer_approval_required");

  // F-027: Root absolute deadline enforcement & clamping!
  const parentRuntimeMs = Math.min(
    parentBudget.maxRuntimeMs ?? DEFAULT_DELEGATION_BUDGET.maxRuntimeMs!,
    rootBudget.maxRuntimeMs ?? DEFAULT_DELEGATION_BUDGET.maxRuntimeMs!,
  );
  const requestedRuntimeMs = input.requestedBudget?.maxRuntimeMs ?? parentRuntimeMs;
  const childRuntimeMs = Math.max(10_000, Math.min(parentRuntimeMs, requestedRuntimeMs));

  const inheritedRootDeadlineStr = rootRow?.rootDeadlineAt ?? input.parentRootDeadlineAt ?? undefined;
  const inheritedRootDeadlineMs = inheritedRootDeadlineStr ? Date.parse(inheritedRootDeadlineStr) : NaN;
  const requestedRootDeadlineMs = input.requestedRootDeadlineAt ? Date.parse(input.requestedRootDeadlineAt) : NaN;

  let rootDeadlineMs = Number.isFinite(inheritedRootDeadlineMs)
    ? inheritedRootDeadlineMs
    : (nowMs + parentRuntimeMs);
  if (Number.isFinite(requestedRootDeadlineMs)) {
    // Callers may narrow a root deadline, NEVER extend an inherited root deadline!
    rootDeadlineMs = Math.min(rootDeadlineMs, requestedRootDeadlineMs);
  }
  if (rootDeadlineMs <= nowMs) {
    throw new ParticipantError(
      `Root delegation deadline expired at ${new Date(rootDeadlineMs).toISOString()}; cannot admit subtask.`,
      "deadline_exceeded",
      409,
    );
  }

  const effectiveDeadlineMs = Math.min(nowMs + childRuntimeMs, rootDeadlineMs);
  const childBudget: DelegationBudget = {
    maxDepth: Math.min(effectiveMaxDepth, input.requestedBudget?.maxDepth ?? effectiveMaxDepth),
    maxSubtasks: Math.min(effectiveMaxSubtasks, input.requestedBudget?.maxSubtasks ?? effectiveMaxSubtasks),
    maxConcurrentSubtasks: targetConcurrentCap,
    maxRuntimeMs: Math.min(childRuntimeMs, Math.max(10_000, rootDeadlineMs - nowMs)),
  };

  return {
    nextDepth,
    completionPolicy,
    childBudget,
    childRuntimeMs: childBudget.maxRuntimeMs!,
    rootDeadlineAt: new Date(rootDeadlineMs).toISOString(),
    effectiveDeadlineAt: new Date(effectiveDeadlineMs).toISOString(),
    maxConcurrentSubtasks: targetConcurrentCap,
  };
}
