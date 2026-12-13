/**
 * Authorized Parent/Child Work-Session Delegation Authority
 * (F-001, F-003, F-004, F-008, F-025, F-026, F-027, Section 14).
 *
 * Security & lifecycle invariants:
 * - F-025: Enforces EXPLICIT parent work-session control relationship. Generic
 *   `task:supervise` capability NEVER authorizes delegating subtasks from
 *   arbitrary unrelated work sessions!
 * - F-018: Enforces intersection of `participant.workspaceScope` AND
 *   `principalAuthorizedWorkspaceIds`.
 * - F-027: Enforces root-bounded delegation budgets (`maxDepth`, `maxSubtasks`,
 *   `maxConcurrentSubtasks`, `maxRuntimeMs`, `rootDeadlineAt`) and non-weakening
 *   `completionPolicy` transactionally inside the admission transaction.
 * - F-026: Uses canonical `admitCanonicalDelegatedWorkSession()` in
 *   `src/bridge/dispatch/session-admission.ts` for all session/run/attempt/claim writes.
 * - Idempotent `clientMutationId` binds to authenticated principal + canonical
 *   request fingerprint.
 */
import { createHash } from "node:crypto";
import type { AgentRegistryManager } from "../acp-registry.js";
import { admitCanonicalDelegatedWorkSession } from "../bridge/dispatch/session-admission.js";
import type { DatabaseHandle } from "../db/client.js";
import type { EventStore } from "../event-log.js";
import type { WorkSessionManager } from "../work-sessions.js";
import {
  enforceDelegationBudgetTransactional,
  parseDelegationBudget,
} from "./delegation-budget.js";
import { hashTaskText } from "./execution-binding.js";
import type { ParticipantStore } from "./store.js";
import {
  ParticipantError,
  type DelegationBudget,
} from "./types.js";
import { assertParticipantWorkspaceAuthorized } from "./workspace-authority.js";

export interface DelegateSubtaskInput {
  parentWorkSessionId: string;
  task: string;
  targetParticipantId: string;
  /** Server-authenticated delegating participant ID (from transport context or verified credential). */
  delegatingParticipantId?: string;
  delegatingParticipantCredential?: string;
  trustedTransportAuthenticated?: boolean;
  operatorReviewerPrincipalId?: string;
  completionPolicy?: "agent_completion" | "reviewer_approval_required" | "webui_approval_required";
  baselineSnapshotKind?: string;
  baselineSnapshotRef?: string;
  clientMutationId?: string;
  budget?: Partial<DelegationBudget>;
  rootDeadlineAt?: string;
  principalAuthorizedWorkspaceIds?: ReadonlySet<string>;
}

export interface DelegateSubtaskResult {
  assignmentId: string;
  childWorkSessionId: string;
  parentWorkSessionId: string;
  rootWorkSessionId: string;
  workspaceSessionId: string;
  delegationDepth: number;
  delegatingParticipantId?: string;
  assignedParticipantId: string;
  runId?: string;
  dispatchAttemptId?: string;
  taskSha256: string;
  completionPolicy: "agent_completion" | "reviewer_approval_required" | "webui_approval_required";
  claimToken: string;
  rootDeadlineAt: string;
  deadlineAt: string;
  budget: DelegationBudget;
}

export interface DelegationAuthorityDeps {
  db: DatabaseHandle;
  participants: ParticipantStore;
  workSessions: WorkSessionManager;
  eventStore: EventStore;
  agentRegistry?: AgentRegistryManager;
}

const TERMINAL_SESSION_STATUSES = new Set([
  "approved",
  "rejected",
  "cancelled",
  "failed",
  "failed_protocol",
]);

function scopedIdempotencyKey(principalKey: string, clientMutationId: string): string {
  const hash = createHash("sha256")
    .update(`${principalKey}:${clientMutationId}`, "utf8")
    .digest("hex")
    .slice(0, 24);
  return `${clientMutationId}#${hash}`;
}

export function createDelegationAuthority(deps: DelegationAuthorityDeps) {
  function delegateSubtask(input: DelegateSubtaskInput): DelegateSubtaskResult {
    const task = input.task.trim();
    if (!task) {
      throw new ParticipantError("Delegated subtask requires a non-empty task.", "bad_request", 400);
    }
    const taskSha256 = hashTaskText(task);

    const parentRow = deps.db.sqlite.prepare(`
      select id,
             workspace_session_id as workspaceSessionId,
             status,
             completion_policy as completionPolicy,
             submitted_by as submittedBy,
             root_work_session_id as rootWorkSessionId,
             delegation_depth as delegationDepth,
             delegating_participant_id as delegatingParticipantId,
             assigned_participant_id as assignedParticipantId,
             delegation_budget_json as delegationBudgetJson,
             delegation_runtime_budget_ms as delegationRuntimeBudgetMs,
             root_deadline_at as rootDeadlineAt,
             max_concurrent_subtasks as maxConcurrentSubtasks,
             baseline_snapshot_kind as baselineSnapshotKind,
             baseline_snapshot_ref as baselineSnapshotRef,
             owner_context_id as ownerContextId,
             principal_id as principalId
        from work_sessions
       where id = ?
       limit 1
    `).get(input.parentWorkSessionId) as {
      id: string;
      workspaceSessionId: string;
      status: string;
      completionPolicy: string;
      submittedBy: string;
      rootWorkSessionId?: string | null;
      delegationDepth?: number | null;
      delegatingParticipantId?: string | null;
      assignedParticipantId?: string | null;
      delegationBudgetJson?: string | null;
      delegationRuntimeBudgetMs?: number | null;
      rootDeadlineAt?: string | null;
      maxConcurrentSubtasks?: number | null;
      baselineSnapshotKind?: string | null;
      baselineSnapshotRef?: string | null;
      ownerContextId?: string | null;
      principalId?: string | null;
    } | undefined;

    if (!parentRow) {
      throw new ParticipantError(`Parent work session not found: ${input.parentWorkSessionId}`, "not_found", 404);
    }
    if (TERMINAL_SESSION_STATUSES.has(parentRow.status) || parentRow.status === "cancelling") {
      throw new ParticipantError(
        `Parent work session ${input.parentWorkSessionId} is ${parentRow.status}; cannot delegate subtasks.`,
        "conflict",
        409,
      );
    }

    // 1. Authorize delegator + enforce STRICT explicit parent work-session authority (F-004, F-025).
    let delegatingPrincipalId = input.operatorReviewerPrincipalId;
    if (input.delegatingParticipantId) {
      const delegator = input.trustedTransportAuthenticated
        ? deps.participants.get(input.delegatingParticipantId)
        : deps.participants.verifyCredential(
            input.delegatingParticipantId,
            input.delegatingParticipantCredential,
          );
      if (!delegator) {
        throw new ParticipantError(`Unknown delegating participant: ${input.delegatingParticipantId}`, "not_found", 404);
      }
      if (delegator.enrollmentStatus !== "approved") {
        throw new ParticipantError(`Delegating participant ${delegator.participantId} is ${delegator.enrollmentStatus}.`, "not_approved", 403);
      }
      if (!delegator.effectiveCapabilities.includes("task:delegate")) {
        throw new ParticipantError(
          `Participant ${delegator.participantId} is not authorized with task:delegate capability.`,
          "forbidden",
          403,
        );
      }
      assertParticipantWorkspaceAuthorized({
        participantId: delegator.participantId,
        scope: delegator.workspaceScope,
        workspaceId: parentRow.workspaceSessionId,
        principalAuthorizedWorkspaceIds: input.principalAuthorizedWorkspaceIds,
      });

      // F-025: Generic `task:supervise` NEVER grants control over arbitrary
      // unrelated parent sessions. Caller MUST hold an explicit control
      // relationship with THIS exact parent work session.
      const parentClaim = deps.participants.getClaimForWorkSession(parentRow.id);
      const isExplicitSessionController =
        parentRow.assignedParticipantId === delegator.participantId
        || parentClaim?.participantId === delegator.participantId
        || parentRow.delegatingParticipantId === delegator.participantId
        || parentRow.submittedBy === `participant:${delegator.participantId}`
        || (parentRow.principalId !== null && parentRow.principalId !== undefined && parentRow.principalId === delegator.principalId);

      if (!isExplicitSessionController) {
        throw new ParticipantError(
          `Participant ${delegator.participantId} does not hold explicit orchestration authority over parent work session ${parentRow.id}.`,
          "parent_authority_denied",
          403,
        );
      }
      delegatingPrincipalId = delegator.principalId;
    } else if (!input.operatorReviewerPrincipalId) {
      throw new ParticipantError(
        "Delegation requires either an authorized participant with task:delegate or an authenticated operator/reviewer.",
        "forbidden",
        403,
      );
    }

    // 2. Enforce target participant eligibility & workspace scope intersection (F-003, F-018).
    const target = deps.participants.get(input.targetParticipantId);
    if (!target) {
      throw new ParticipantError(`Target participant not found: ${input.targetParticipantId}`, "not_found", 404);
    }
    if (target.enrollmentStatus !== "approved") {
      throw new ParticipantError(`Target participant ${target.participantId} is ${target.enrollmentStatus}, not approved.`, "not_approved", 403);
    }
    if (!target.alive) {
      throw new ParticipantError(`Target participant ${target.participantId} heartbeat lease has expired.`, "conflict", 409);
    }
    if (!target.effectiveCapabilities.includes("task:execute")) {
      throw new ParticipantError(`Target participant ${target.participantId} lacks effective task:execute capability.`, "forbidden", 403);
    }
    assertParticipantWorkspaceAuthorized({
      participantId: target.participantId,
      scope: target.workspaceScope,
      workspaceId: parentRow.workspaceSessionId,
      principalAuthorizedWorkspaceIds: input.principalAuthorizedWorkspaceIds,
    });

    const rawIdemKey = input.clientMutationId?.trim() || undefined;
    const callerKey = input.delegatingParticipantId ?? delegatingPrincipalId ?? "operator";
    const boundIdemKey = rawIdemKey ? scopedIdempotencyKey(callerKey, rawIdemKey) : undefined;
    const rootWorkSessionId = parentRow.rootWorkSessionId ?? parentRow.id;
    const baselineKind = input.baselineSnapshotKind ?? parentRow.baselineSnapshotKind ?? undefined;
    const baselineRef = input.baselineSnapshotRef ?? parentRow.baselineSnapshotRef ?? undefined;

    // 3. Transactionally verify idempotency, enforce root budgets/deadlines (F-027),
    //    and admit child work session via canonical admission helper (F-026).
    return deps.db.sqlite.transaction(() => {
      if (boundIdemKey) {
        const existingClaim = deps.db.sqlite.prepare(`
          select c.work_session_id as workSessionId, c.assignment_id as assignmentId,
                 c.participant_id as participantId, c.claim_token as claimToken,
                 c.run_id as runId, c.dispatch_attempt_id as dispatchAttemptId,
                 c.deadline_at as deadlineAt,
                 ws.parent_work_session_id as parentWorkSessionId,
                 ws.root_work_session_id as rootWorkSessionId,
                 ws.workspace_session_id as workspaceSessionId,
                 ws.delegation_depth as delegationDepth,
                 ws.delegating_participant_id as delegatingParticipantId,
                 ws.task_sha256 as taskSha256,
                 ws.completion_policy as completionPolicy,
                 ws.delegation_budget_json as delegationBudgetJson,
                 ws.delegation_runtime_budget_ms as delegationRuntimeBudgetMs,
                 ws.root_deadline_at as rootDeadlineAt,
                 ws.max_concurrent_subtasks as maxConcurrentSubtasks
            from participant_task_claims c
            join work_sessions ws on ws.id = c.work_session_id
           where c.idempotency_key = ?
             and ws.parent_work_session_id = ?
           limit 1
        `).get(boundIdemKey, parentRow.id) as Record<string, unknown> | undefined;
        if (existingClaim) {
          if (existingClaim.taskSha256 !== taskSha256 || existingClaim.participantId !== input.targetParticipantId) {
            throw new ParticipantError(
              `Delegation idempotency key ${rawIdemKey} was already used for different task or target participant.`,
              "conflict",
              409,
            );
          }
          const resolvedDeadline = String(existingClaim.deadlineAt ?? new Date().toISOString());
          return {
            assignmentId: String(existingClaim.assignmentId),
            childWorkSessionId: String(existingClaim.workSessionId),
            parentWorkSessionId: parentRow.id,
            rootWorkSessionId: String(existingClaim.rootWorkSessionId ?? parentRow.id),
            workspaceSessionId: String(existingClaim.workspaceSessionId),
            delegationDepth: Number(existingClaim.delegationDepth ?? 1),
            ...(existingClaim.delegatingParticipantId ? { delegatingParticipantId: String(existingClaim.delegatingParticipantId) } : {}),
            assignedParticipantId: String(existingClaim.participantId),
            ...(existingClaim.runId ? { runId: String(existingClaim.runId) } : {}),
            ...(existingClaim.dispatchAttemptId ? { dispatchAttemptId: String(existingClaim.dispatchAttemptId) } : {}),
            taskSha256,
            completionPolicy: (existingClaim.completionPolicy === "agent_completion"
              ? "agent_completion"
              : existingClaim.completionPolicy === "webui_approval_required"
                ? "webui_approval_required"
                : "reviewer_approval_required") as "agent_completion" | "reviewer_approval_required" | "webui_approval_required",
            claimToken: String(existingClaim.claimToken),
            rootDeadlineAt: String(existingClaim.rootDeadlineAt ?? resolvedDeadline),
            deadlineAt: resolvedDeadline,
            budget: parseDelegationBudget(
              existingClaim.delegationBudgetJson as string | null,
              existingClaim.delegationRuntimeBudgetMs as number | null,
              existingClaim.maxConcurrentSubtasks as number | null,
            ),
          };
        }
      }

      const enforced = enforceDelegationBudgetTransactional({
        db: deps.db,
        parentWorkSessionId: parentRow.id,
        rootWorkSessionId,
        parentDepth: Number(parentRow.delegationDepth ?? 0),
        parentCompletionPolicy: parentRow.completionPolicy,
        parentBudgetJson: parentRow.delegationBudgetJson,
        parentRuntimeBudgetMs: parentRow.delegationRuntimeBudgetMs,
        parentRootDeadlineAt: parentRow.rootDeadlineAt,
        parentMaxConcurrentSubtasks: parentRow.maxConcurrentSubtasks,
        requestedCompletionPolicy: input.completionPolicy,
        requestedBudget: input.budget,
        requestedRootDeadlineAt: input.rootDeadlineAt,
      });

      const admitted = admitCanonicalDelegatedWorkSession(deps, {
        parentWorkSessionId: parentRow.id,
        rootWorkSessionId,
        workspaceSessionId: parentRow.workspaceSessionId,
        delegationDepth: enforced.nextDepth,
        delegatingParticipantId: input.delegatingParticipantId,
        delegatingPrincipalId: delegatingPrincipalId ?? parentRow.principalId ?? undefined,
        ownerContextId: parentRow.ownerContextId ?? undefined,
        targetParticipant: target,
        task,
        taskSha256,
        completionPolicy: enforced.completionPolicy,
        budget: enforced.childBudget,
        childRuntimeMs: enforced.childRuntimeMs,
        rootDeadlineAt: enforced.rootDeadlineAt,
        effectiveDeadlineAt: enforced.effectiveDeadlineAt,
        maxConcurrentSubtasks: enforced.maxConcurrentSubtasks,
        baselineSnapshotKind: baselineKind,
        baselineSnapshotRef: baselineRef,
        idempotencyKey: boundIdemKey,
        principalAuthorizedWorkspaceIds: input.principalAuthorizedWorkspaceIds,
      });

      return {
        assignmentId: admitted.claim.assignmentId,
        childWorkSessionId: admitted.childWorkSessionId,
        parentWorkSessionId: parentRow.id,
        rootWorkSessionId,
        workspaceSessionId: parentRow.workspaceSessionId,
        delegationDepth: enforced.nextDepth,
        ...(input.delegatingParticipantId ? { delegatingParticipantId: input.delegatingParticipantId } : {}),
        assignedParticipantId: target.participantId,
        ...(admitted.runId ? { runId: admitted.runId } : {}),
        ...(admitted.dispatchAttemptId ? { dispatchAttemptId: admitted.dispatchAttemptId } : {}),
        taskSha256,
        completionPolicy: enforced.completionPolicy,
        claimToken: admitted.claim.claimToken,
        rootDeadlineAt: enforced.rootDeadlineAt,
        deadlineAt: enforced.effectiveDeadlineAt,
        budget: enforced.childBudget,
      };
    })();
  }

  return { delegateSubtask };
}
