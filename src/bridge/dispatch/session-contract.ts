/**
 * Atomic contract binding, brief->full upgrade, and task-identity conflict
 * checks when reusing a fresh undispatched work session.
 */
import { createHash } from "node:crypto";
import type { BridgeConfig } from "../context.js";
import { buildWorkSessionTaskContract, classifyWorkSessionTaskKind } from "../shared.js";
import type { WorkSession } from "../../work-sessions/types.js";
import type { DurableDispatchInput } from "./intent.js";

export function bindFreshSessionContractAndReservation(params: {
  config: BridgeConfig;
  existing: WorkSession;
  input: DurableDispatchInput;
  reservationKey: string;
  task: string;
  intentFingerprint: string;
}): { ok: true; adoptedViaReservation: boolean } | { ok: false; error: string } {
  const { config, existing, input, reservationKey, task, intentFingerprint } = params;
  const taskSha256 = createHash("sha256").update(task, "utf8").digest("hex");
  const existingTaskRow = config.db
    ? config.db.sqlite.prepare("select task_sha256 as taskSha256 from work_sessions where id = ?").get(existing.id) as { taskSha256?: string | null } | undefined
    : undefined;
  if (existingTaskRow?.taskSha256 && existingTaskRow.taskSha256 !== taskSha256) {
    return {
      ok: false,
      error: `Work session ${existing.id} is already bound to a different task identity; refuse conflicting dispatch reuse.`,
    };
  }
  if (existing.taskKind && input.taskKind && existing.taskKind !== input.taskKind) {
    return {
      ok: false,
      error: `Work session ${existing.id} is bound to taskKind="${existing.taskKind}" and cannot be reused as taskKind="${input.taskKind}".`,
    };
  }

  let adoptedViaReservation = false;
  const runAtomic = () => {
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
        reservationKey,
        workSessionId: existing.id,
        taskFingerprint: intentFingerprint,
      });
      if (claim.workSessionId !== existing.id) {
        throw new Error("The initial reservation is bound to a different session.");
      }
      adoptedViaReservation = !claim.created;
    }
  };

  try {
    if (config.db) {
      config.db.sqlite.transaction(runAtomic).immediate();
    } else {
      runAtomic();
    }
    return { ok: true, adoptedViaReservation };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
