/**
 * Canonical Work-Session Admission Authority (R-007, F-026).
 *
 * Single canonical admission module shared by BOTH ordinary agent dispatch
 * (`admitWorkSessionForDispatch`) and delegated federated participant tasks
 * (`admitCanonicalDelegatedWorkSession`).
 */
import { createHash, randomUUID } from "node:crypto";
import type { AgentRegistryManager } from "../../acp-registry.js";
import type { DatabaseHandle } from "../../db/client.js";
import type { EventStore } from "../../event-log.js";
import type { ParticipantStore } from "../../participants/store.js";
import type { DelegationBudget, ParticipantRecord, ParticipantTaskClaim } from "../../participants/types.js";
import type { WorkSessionManager } from "../../work-sessions.js";
import { requiresReviewerApproval, workSessionDispatchBlockReason, type CompletionPolicy } from "../../work-sessions/types.js";
import type { BridgeConfig } from "../context.js";
import {
  buildWorkSessionTaskContract,
  classifyWorkSessionTaskKind,
  liveOwnerContextId,
  livePrincipalId,
  requireWorkSessionRead,
  requireWorkSessionMutation,
} from "../shared.js";
import type { DurableDispatchInput, DurableDispatchResult } from "./intent.js";

export type WorkSessionAdmissionOutcome =
  | {
      ok: true;
      workSessionId: string;
      createdSessionForDispatch: boolean;
      adoptedViaReservation: boolean;
    }
  | {
      ok: false;
      result: DurableDispatchResult;
    };

export function initialDispatchReservationKey(config: BridgeConfig, workspaceSessionId: string, mutationId: string): string {
  const owner = livePrincipalId(config) ?? config.principalId;
  return createHash("sha256").update(["initial-dispatch-v1", owner, workspaceSessionId, mutationId].join("\n")).digest("hex");
}

export function boundSessionInitialDispatchKey(workspaceSessionId: string, sessionId: string): string {
  return createHash("sha256").update(JSON.stringify(["bound-session-initial-dispatch-v1", workspaceSessionId, sessionId])).digest("hex");
}

export async function admitWorkSessionForDispatch(
  config: BridgeConfig,
  params: {
    input: DurableDispatchInput;
    workspaceSessionId: string;
    effectiveCompletionPolicy: CompletionPolicy;
    effectiveWorkflowMode?: "direct" | "kontrol_enforced";
    intentFingerprint: string;
  },
): Promise<WorkSessionAdmissionOutcome> {
  const {
    input,
    workspaceSessionId,
    effectiveCompletionPolicy,
    effectiveWorkflowMode,
    intentFingerprint,
  } = params;
  const { task } = input;
  let wsId = input.workSessionId;
  let createdSessionForDispatch = false;
  let reservationKey: string | undefined;
  let reservationFingerprint: string | undefined;
  let adoptedViaReservation = false;

  if (!wsId && input.clientMutationId) {
    reservationFingerprint = intentFingerprint;
    reservationKey = initialDispatchReservationKey(config, workspaceSessionId, input.clientMutationId);
    try {
      const existing = config.agentRegistry.getInitialDispatchReservation(reservationKey);
      if (existing) {
        if (existing.taskFingerprint !== reservationFingerprint) {
          const text = `clientMutationId ${input.clientMutationId} was already used with different task content for this owner and workspace; refusing to bind a second session.`;
          return { ok: false, result: { status: "failed", workspaceSessionId, error: text, isError: true, text } };
        }
        wsId = existing.workSessionId;
        adoptedViaReservation = true;
      }
    } catch (error) {
      const text = `Cannot read the initial-dispatch reservation: ${error instanceof Error ? error.message : String(error)}`;
      return { ok: false, result: { status: "failed", workspaceSessionId, error: text, isError: true, text } };
    }
  }

  if (!wsId) {
    const createReserved = () => {
      if (reservationKey && reservationFingerprint) {
        const prior = config.agentRegistry.getInitialDispatchReservation(reservationKey);
        if (prior) {
          if (prior.taskFingerprint !== reservationFingerprint) throw new Error("Conflicting existing initial-dispatch reservation.");
          wsId = prior.workSessionId;
          adoptedViaReservation = true;
          return;
        }
      }
      const taskKind = input.taskKind ?? classifyWorkSessionTaskKind(task);
      const created = config.workSessions.create({
        workspaceSessionId,
        submittedBy: input.submittedBy ?? "webui",
        title: task.slice(0, 80),
        completionPolicy: effectiveCompletionPolicy,
        workflowMode: effectiveWorkflowMode,
        ownerContextId: liveOwnerContextId(config) ?? config.principalId,
        principalId: livePrincipalId(config),
        taskKind,
        taskContract: buildWorkSessionTaskContract(task, {
          taskKind,
          workflowMode: effectiveWorkflowMode,
          reportDepth: input.reportDepth,
          requiredComponents: input.mission?.acceptanceCriteria?.map((c) => c.id ?? c.description),
        }),
      });
      wsId = created.id;
      createdSessionForDispatch = true;
      if (config.db) {
        const taskSha256 = createHash("sha256").update(task, "utf8").digest("hex");
        config.db.sqlite.prepare(
          "update work_sessions set task_text = coalesce(task_text, ?), task_sha256 = coalesce(task_sha256, ?), root_work_session_id = coalesce(root_work_session_id, id) where id = ?"
        ).run(task, taskSha256, wsId);
      }
      if (reservationKey && reservationFingerprint) {
        const bound = config.agentRegistry.bindInitialDispatchReservation({
          reservationKey, workSessionId: wsId, taskFingerprint: reservationFingerprint,
        });
        if (!bound.created || bound.workSessionId !== wsId) throw new Error("Initial mutation reservation lost; reconcile before launch.");
      }
      const bound = config.agentRegistry.bindInitialDispatchReservation({
        reservationKey: boundSessionInitialDispatchKey(workspaceSessionId, wsId),
        workSessionId: wsId, taskFingerprint: intentFingerprint,
      });
      if (!bound.created || bound.workSessionId !== wsId) throw new Error("Bound initial-dispatch reservation lost; reconcile before launch.");
    };
    try {
      if (config.db) config.db.sqlite.transaction(createReserved).immediate();
      else createReserved();
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return { ok: false, result: { status: "failed", workspaceSessionId, error: text, isError: true, text } };
    }
    if (!wsId) throw new Error("Initial dispatch reservation did not allocate a session.");
  } else {
    const existing = config.workSessions.get(wsId);
    if (!existing) {
      const text = `Unknown work session: ${wsId}.`;
      return { ok: false, result: { status: "failed", workspaceSessionId, error: text, isError: true, text } };
    }
    const access = requireWorkSessionRead(config, existing.id);
    if (access) {
      const text = access.content?.[0]?.text ?? `Forbidden: work-session read for ${wsId}.`;
      return { ok: false, result: { status: "failed", workspaceSessionId, workSessionId: wsId, error: text, isError: true, text } };
    }
    if (existing.workspaceSessionId !== workspaceSessionId) {
      const text = `Work session ${wsId} belongs to a different workspace (${existing.workspaceSessionId}), not ${workspaceSessionId}.`;
      return { ok: false, result: { status: "failed", workspaceSessionId, workSessionId: wsId, error: text, isError: true, text } };
    }
    const latestRun = config.agentRegistry.getRunByWorkSessionId(wsId);
    const freshUndispatchedSession = existing.status === "in_progress" && !existing.latestSubmission && !latestRun;
    // An adopted durable reservation can be observed before mutation
    // authorization. The execution coordinator must still re-check both
    // lifecycle and mutation authority before creating a new attempt.
    if (!adoptedViaReservation) {
      const denial = requireWorkSessionMutation(config, existing.id);
      const lifecycleBlock = workSessionDispatchBlockReason(existing.status);
      const text = denial?.content?.[0]?.text ?? lifecycleBlock
        ?? (!freshUndispatchedSession ? `Work session ${wsId} is not a fresh undispatched session; use its existing continuation or recovery route.` : undefined)
        ?? (!requiresReviewerApproval(existing.completionPolicy)
          ? `Work session ${wsId} does not require reviewer approval.` : undefined);
      if (text) {
        return { ok: false, result: { status: "failed", workspaceSessionId, workSessionId: wsId, error: text, isError: true, text } };
      }
      // Reject conflicting task identities when reusing a fresh undispatched session.
      const taskSha256 = createHash("sha256").update(task, "utf8").digest("hex");
      const existingTaskRow = config.db
        ? config.db.sqlite.prepare("select task_sha256 as taskSha256, task_kind as taskKind from work_sessions where id = ?").get(existing.id) as { taskSha256?: string | null; taskKind?: string | null } | undefined
        : undefined;
      if (existingTaskRow?.taskSha256 && existingTaskRow.taskSha256 !== taskSha256) {
        const text = `Work session ${existing.id} is already bound to a different task identity; refuse conflicting dispatch reuse.`;
        return { ok: false, result: { status: "failed", workspaceSessionId, workSessionId: existing.id, error: text, isError: true, text } };
      }
      if (existing.taskKind && input.taskKind && existing.taskKind !== input.taskKind) {
        const text = `Work session ${existing.id} is bound to taskKind="${existing.taskKind}" and cannot be reused as taskKind="${input.taskKind}".`;
        return { ok: false, result: { status: "failed", workspaceSessionId, workSessionId: existing.id, error: text, isError: true, text } };
      }

      // Bind/upgrade contract and claim initial-dispatch reservation atomically so
      // a reservation conflict rolls back any contract upgrade.
      const bindContractAndReservation = () => {
        if (config.db) {
          const reusedTaskKind = input.taskKind ?? existing.taskKind ?? classifyWorkSessionTaskKind(task);
          const reusedContract = buildWorkSessionTaskContract(task, {
            taskKind: reusedTaskKind,
            workflowMode: existing.workflowMode,
            reportDepth: input.reportDepth,
            requiredComponents: input.mission?.acceptanceCriteria?.map((c) => c.id ?? c.description),
          });
          if (!existing.taskContract) {
            config.db.sqlite.prepare(
              "update work_sessions set task_kind = coalesce(task_kind, ?), task_contract_json = coalesce(task_contract_json, ?), task_text = coalesce(task_text, ?), task_sha256 = coalesce(task_sha256, ?), updated_at = ? where id = ?"
            ).run(reusedTaskKind, JSON.stringify(reusedContract), task, taskSha256, new Date().toISOString(), existing.id);
          } else if (
            (existing.taskContract.reportDepth !== "full" && reusedContract.reportDepth === "full")
            || (!existing.taskContract.requireCompleteReport && reusedContract.requireCompleteReport)
          ) {
            const upgradedContract = {
              ...existing.taskContract,
              ...reusedContract,
              ...(existing.taskContract.auditSource ? { auditSource: existing.taskContract.auditSource } : {}),
              ...(existing.taskContract.requiredComponents?.length && !reusedContract.requiredComponents?.length
                ? { requiredComponents: existing.taskContract.requiredComponents }
                : {}),
            };
            config.db.sqlite.prepare(
              "update work_sessions set task_kind = coalesce(task_kind, ?), task_contract_json = ?, task_text = coalesce(task_text, ?), task_sha256 = coalesce(task_sha256, ?), updated_at = ? where id = ?"
            ).run(reusedTaskKind, JSON.stringify(upgradedContract), task, taskSha256, new Date().toISOString(), existing.id);
          }
        }
        if (input.workSessionId) {
          const claim = config.agentRegistry.bindInitialDispatchReservation({
            reservationKey: boundSessionInitialDispatchKey(workspaceSessionId, existing.id),
            workSessionId: existing.id,
            taskFingerprint: intentFingerprint,
          });
          if (claim.workSessionId !== existing.id) throw new Error("The initial reservation is bound to a different session.");
          adoptedViaReservation = !claim.created;
        }
      };

      try {
        if (config.db) {
          config.db.sqlite.transaction(bindContractAndReservation).immediate();
        } else {
          bindContractAndReservation();
        }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        return { ok: false, result: { status: "failed", workspaceSessionId, workSessionId: existing.id, error: text, isError: true, text } };
      }
    } else if (input.workSessionId) {
      try {
        const claim = config.agentRegistry.bindInitialDispatchReservation({
          reservationKey: boundSessionInitialDispatchKey(workspaceSessionId, existing.id),
          workSessionId: existing.id,
          taskFingerprint: intentFingerprint,
        });
        if (claim.workSessionId !== existing.id) throw new Error("The initial reservation is bound to a different session.");
        adoptedViaReservation = !claim.created;
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        return { ok: false, result: { status: "failed", workspaceSessionId, workSessionId: existing.id, error: text, isError: true, text } };
      }
    }
  }
  return {
    ok: true,
    workSessionId: wsId,
    createdSessionForDispatch,
    adoptedViaReservation,
  };
}

export interface AdmitCanonicalDelegatedWorkSessionDeps {
  db: DatabaseHandle;
  workSessions: WorkSessionManager;
  participants: ParticipantStore;
  eventStore: EventStore;
  agentRegistry?: AgentRegistryManager;
}

export interface AdmitCanonicalDelegatedWorkSessionInput {
  parentWorkSessionId: string;
  rootWorkSessionId: string;
  workspaceSessionId: string;
  delegationDepth: number;
  delegatingParticipantId?: string;
  delegatingPrincipalId?: string;
  ownerContextId?: string;
  targetParticipant: ParticipantRecord;
  task: string;
  taskSha256: string;
  completionPolicy: CompletionPolicy;
  budget: DelegationBudget;
  childRuntimeMs: number;
  rootDeadlineAt: string;
  effectiveDeadlineAt: string;
  maxConcurrentSubtasks: number;
  baselineSnapshotKind?: string;
  baselineSnapshotRef?: string;
  idempotencyKey?: string;
  principalAuthorizedWorkspaceIds?: ReadonlySet<string>;
}

export interface AdmitCanonicalDelegatedWorkSessionResult {
  childWorkSessionId: string;
  completionPolicy: CompletionPolicy;
  claim: ParticipantTaskClaim;
  runId?: string;
  dispatchAttemptId?: string;
}

/**
 * Canonical delegated participant work-session admission (F-026).
 * Must be invoked inside an active SQLite transaction owned by the caller so
 * budget checks + work-session admission + run/attempt + claim insertion are
 * strictly atomic against concurrent delegations.
 */
export function admitCanonicalDelegatedWorkSession(
  deps: AdmitCanonicalDelegatedWorkSessionDeps,
  input: AdmitCanonicalDelegatedWorkSessionInput,
): AdmitCanonicalDelegatedWorkSessionResult {
  const childWorkflowMode = requiresReviewerApproval(input.completionPolicy) ? "kontrol_enforced" : "direct";
  const childTaskKind = classifyWorkSessionTaskKind(input.task);
  const childTaskContract = buildWorkSessionTaskContract(input.task, {
    taskKind: childTaskKind,
    workflowMode: childWorkflowMode,
  });
  const child = deps.workSessions.create({
    workspaceSessionId: input.workspaceSessionId,
    submittedBy: input.delegatingParticipantId
      ? `participant:${input.delegatingParticipantId}`
      : (input.delegatingPrincipalId ?? "reviewer"),
    title: input.task.slice(0, 80),
    taskKind: childTaskKind,
    taskContract: childTaskContract,
    completionPolicy: input.completionPolicy,
    workflowMode: childWorkflowMode,
    ownerContextId: input.ownerContextId,
    principalId: input.delegatingPrincipalId,
  });

  deps.db.sqlite.prepare(`
    update work_sessions
       set parent_work_session_id = ?,
           root_work_session_id = ?,
           delegation_depth = ?,
           delegating_participant_id = ?,
           assigned_participant_id = ?,
           delegation_budget_json = ?,
           delegation_runtime_budget_ms = ?,
           root_deadline_at = ?,
           max_concurrent_subtasks = ?,
           task_text = ?,
           task_sha256 = ?,
           baseline_snapshot_kind = ?,
           baseline_snapshot_ref = ?
     where id = ?
  `).run(
    input.parentWorkSessionId,
    input.rootWorkSessionId,
    input.delegationDepth,
    input.delegatingParticipantId ?? null,
    input.targetParticipant.participantId,
    JSON.stringify(input.budget),
    input.childRuntimeMs,
    input.rootDeadlineAt,
    input.maxConcurrentSubtasks,
    input.task,
    input.taskSha256,
    input.baselineSnapshotKind ?? null,
    input.baselineSnapshotRef ?? null,
    child.id,
  );

  let runId: string | undefined;
  let dispatchAttemptId: string | undefined;
  if (deps.agentRegistry) {
    const run = deps.agentRegistry.createRun({
      agentId: input.targetParticipant.acpAgentId ?? input.targetParticipant.participantId,
      agentName: input.targetParticipant.displayName,
      workSessionId: child.id,
      workspaceSessionId: input.workspaceSessionId,
      inputPreview: input.task.slice(0, 160),
      inputTask: input.task,
    });
    runId = run.runId;
    dispatchAttemptId = input.idempotencyKey
      ? `pdisp_${input.idempotencyKey}_${randomUUID().slice(0, 6)}`
      : `pdisp_${randomUUID()}`;
    deps.agentRegistry.beginDispatchAttempt({
      key: dispatchAttemptId,
      runId: run.runId,
      agentId: input.targetParticipant.acpAgentId ?? input.targetParticipant.participantId,
      attemptNumber: 1,
    });
  }

  const claim = deps.participants.assignWorkSession({
    workSessionId: child.id,
    participantId: input.targetParticipant.participantId,
    runId,
    dispatchAttemptId,
    deadlineAt: input.effectiveDeadlineAt,
    idempotencyKey: input.idempotencyKey,
    principalAuthorizedWorkspaceIds: input.principalAuthorizedWorkspaceIds,
  });

  deps.eventStore.appendEvent({
    type: "participant.subtask.delegated",
    sessionId: input.parentWorkSessionId,
    payload: {
      parentWorkSessionId: input.parentWorkSessionId,
      rootWorkSessionId: input.rootWorkSessionId,
      childWorkSessionId: child.id,
      assignmentId: claim.assignmentId,
      delegationDepth: input.delegationDepth,
      delegatingParticipantId: input.delegatingParticipantId,
      assignedParticipantId: input.targetParticipant.participantId,
      taskSha256: input.taskSha256,
      completionPolicy: child.completionPolicy,
      rootDeadlineAt: input.rootDeadlineAt,
      deadlineAt: input.effectiveDeadlineAt,
      budget: input.budget,
    },
  });

  return {
    childWorkSessionId: child.id,
    completionPolicy: child.completionPolicy,
    claim,
    runId,
    dispatchAttemptId,
  };
}
