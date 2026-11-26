/**
 * Authoritative supervisor-phase mutation guard (P0-2 & P0-16).
 *
 * Single pure decision function answering:
 *   "Is this class of mutation legal for this actor at this point in the
 *    supervisor lifecycle?"
 *
 * Recovery authority (globalRecoveryCapability) may widen scope, NEVER bypass
 * state-machine legality. Automated WebUI reviewers NEVER receive human-override
 * authority.
 */
import type { SupervisorRuns } from "../supervisor-runs.js";
import type { WorkSession } from "../work-sessions.js";

export type SupervisorMutation =
  | "semantic_decision"
  | "request_correction"
  | "approve"
  | "reject"
  | "manual_verification"
  | "handoff"
  | "pause"
  | "resume"
  | "cancel"
  | "human_override";

export type SupervisorActorKind =
  | "internal_supervisor"
  | "webui_automation"
  | "external_invocation_reviewer"
  | "authenticated_human_reviewer"
  | "owner"
  | "worker";

export interface EvaluateSupervisorMutationInput {
  run: ReturnType<SupervisorRuns["getByWorkSession"]>;
  session: WorkSession | undefined;
  actorKind: SupervisorActorKind;
  mutation: SupervisorMutation;
}

export type SupervisorMutationDecision =
  | { allowed: true }
  | { allowed: false; code: string; reason: string };

const TERMINAL_SUPERVISOR_STATUSES = new Set(["completed", "failed", "cancelled"]);

export function evaluateSupervisorMutationAuthority(
  input: EvaluateSupervisorMutationInput,
): SupervisorMutationDecision {
  const { run, actorKind, mutation } = input;

  // Workers may never perform reviewer/supervisor mutations.
  if (actorKind === "worker") {
    return {
      allowed: false,
      code: "worker_mutation_forbidden",
      reason: `Workers are not authorized to perform supervisor/reviewer mutation "${mutation}".`,
    };
  }

  // Internal Kontrol supervisor runtime is authorized for its own transitions.
  if (actorKind === "internal_supervisor") {
    return { allowed: true };
  }

  const isAutomatedReviewer = actorKind === "webui_automation" || actorKind === "external_invocation_reviewer";

  // No supervisor run exists for this session: ordinary review/session lifecycle applies,
  // except automated reviewers are still restricted to narrow settlement mutations.
  if (!run) {
    if (isAutomatedReviewer) {
      if (mutation === "semantic_decision" || mutation === "request_correction" || mutation === "approve" || mutation === "reject") {
        return { allowed: true };
      }
      return {
        allowed: false,
        code: "automated_reviewer_mutation_forbidden",
        reason: `Automated reviewer (${actorKind}) is not authorized for "${mutation}".`,
      };
    }
    return { allowed: true };
  }

  // Terminal supervisor runs block all workflow mutations.
  if (TERMINAL_SUPERVISOR_STATUSES.has(run.status)) {
    return {
      allowed: false,
      code: "supervisor_terminal",
      reason: `Supervisor run ${run.id} is terminal (${run.status}); "${mutation}" is no longer permitted.`,
    };
  }

  // Automated reviewer capability profile: narrow aperture only.
  if (isAutomatedReviewer) {
    if (mutation === "human_override") {
      return {
        allowed: false,
        code: "webui_automation_override_forbidden",
        reason: `Automated reviewer (${actorKind}) cannot invoke human override.`,
      };
    }
    if (mutation === "semantic_decision") {
      if (run.decisionMode === "webui_guarded" && run.status === "evaluation_pending") {
        return { allowed: true };
      }
      return {
        allowed: false,
        code: "supervisor_phase_mismatch",
        reason: `semantic_decision requires a webui_guarded run in evaluation_pending (current: ${run.decisionMode}/${run.status}).`,
      };
    }
    // During active supervised execution or webui_guarded evaluation, automated reviewers
    // may NEVER bypass the supervisor with direct approve/reject/correction/handoff/verify.
    return {
      allowed: false,
      code: "webui_automation_phase_forbidden",
      reason: `Automated reviewer (${actorKind}) cannot perform "${mutation}" while supervisor run ${run.id} is in "${run.status}".`,
    };
  }

  // Authenticated human reviewer / owner rules:
  if (mutation === "pause" || mutation === "resume" || mutation === "cancel") {
    return { allowed: true };
  }

  if (mutation === "semantic_decision") {
    if (run.decisionMode === "webui_guarded" && run.status === "evaluation_pending") {
      return { allowed: true };
    }
    return {
      allowed: false,
      code: "supervisor_phase_mismatch",
      reason: `semantic_decision is only valid during evaluation_pending for webui_guarded runs (current: ${run.status}).`,
    };
  }

  // P0-16: Do not let ordinary review feedback bypass webui_guarded evaluation_pending!
  if (run.decisionMode === "webui_guarded" && run.status === "evaluation_pending") {
    if (mutation === "approve" || mutation === "reject" || mutation === "request_correction" || mutation === "handoff") {
      return {
        allowed: false,
        code: "webui_guarded_evaluation_pending",
        reason: `Supervisor run ${run.id} is in webui_guarded evaluation_pending; settle via submit_supervisor_decision or pause/escalate to awaiting_human first.`,
      };
    }
  }

  // Active execution/verification phases: block out-of-order verdicts.
  if (["created", "worker_active", "awaiting_submission", "verification_pending", "verifying"].includes(run.status)) {
    if (mutation === "approve" || mutation === "reject" || mutation === "request_correction") {
      return {
        allowed: false,
        code: "supervisor_phase_busy",
        reason: `Cannot perform "${mutation}" while supervisor run ${run.id} is in "${run.status}".`,
      };
    }
    // Manual verification and explicit handoff remain permitted for human reviewers outside evaluation_pending.
    return { allowed: true };
  }

  if (run.status === "correction_pending") {
    if (mutation === "request_correction" || mutation === "handoff" || mutation === "manual_verification" || mutation === "reject") {
      return { allowed: true };
    }
    if (mutation === "approve") {
      return {
        allowed: false,
        code: "supervisor_correction_pending",
        reason: `Supervisor run ${run.id} is in correction_pending; apply correction or escalate to awaiting_human before approving.`,
      };
    }
    return { allowed: true };
  }

  if (run.status === "approval_pending") {
    if (mutation === "approve" || mutation === "reject" || mutation === "request_correction" || mutation === "manual_verification") {
      return { allowed: true };
    }
    return { allowed: true };
  }

  if (run.status === "awaiting_human" || run.status === "paused") {
    // Explicit human intervention is allowed at awaiting_human/paused (deterministic
    // approval predicate still applies for approval).
    return { allowed: true };
  }

  return { allowed: true };
}
