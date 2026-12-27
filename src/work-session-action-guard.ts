import type { WorkSessionManager } from "./work-sessions.js";
import { isTerminalWorkSessionStatus, isWorkSessionReviewPending, requiresReviewerApproval, validWorkSessionPolicy } from "./work-sessions/types.js";

/**
 * Action classes map concrete tools onto coarse categories so a reviewer can
 * constrain what a worker may do next via `allowedNextActions`.
 */
export type ActionClass =
  | "read_files"
  | "edit_files"
  | "run_commands"
  | "resubmit"
  | "await_feedback"
  | "cancel";

export const TOOL_TO_ACTION_CLASS: Record<string, ActionClass> = {
  read: "read_files",
  ls: "read_files",
  grep: "read_files",
  glob: "read_files",
  git_status: "read_files",
  git_log: "read_files",
  git_diff: "read_files",
  git_show: "read_files",
  write: "edit_files",
  edit: "edit_files",
  apply_patch: "edit_files",
  "kontrol-read": "read_files",
  "kontrol-grep": "read_files",
  "kontrol-glob": "read_files",
  "kontrol-write": "edit_files",
  "kontrol-edit": "edit_files",
  bash: "run_commands",
  "kontrol-shell": "run_commands",
  exec_command: "run_commands",
  submit_for_review: "resubmit",
  "kontrol-submit-work-to-webui": "resubmit",
  await_review_feedback: "await_feedback",
  check_review_status: "await_feedback",
  get_work_session: "await_feedback",
  get_review_submission: "read_files",
  await_work_session_events: "await_feedback",
  cancel: "cancel",
  cancel_work_session: "cancel",
};

/** Tools/actions that must ALWAYS remain available so a worker cannot deadlock. */
export const ALWAYS_ALLOWED_ACTION_CLASSES: ReadonlySet<ActionClass> = new Set<ActionClass>([
  "await_feedback",
  "cancel",
]);

export interface RequiredAction {
  id: string;
  description: string;
  actionClass?: ActionClass;
  verification?: {
    type: "test_command" | "file_changed" | "reviewer_only";
    value?: string;
  };
}

/**
 * Authorize a concrete tool invocation against the latest work-session verdict.
 *
 * When the latest verdict for the session is `changes_requested`, the worker's
 * `allowedNextActions` (action classes) is enforced. A tool whose action class
 * is NOT in the allowed set is rejected — this turns "allowedNextActions" from
 * advisory text into a real gate.
 *
 * `await_feedback` and `cancel` remain available during ordinary review so a
 * worker can observe feedback or exit. During cancellation, those are the only
 * permitted action classes; all work is fenced until shutdown is confirmed.
 *
 * IMPORTANT: this guard reads the *latest* feedback. The authoritative verifier
 * (review workflow) decides whether resubmission is accepted; this guard merely
 * blocks clearly-forbidden tools between verdict and resubmission.
 */
/** Server-owned scheduled execution policy bound to the dispatch attempt. */
export interface ScheduledExecutionPolicy {
  executionMode?: string;
  workspaceAccess?: string;
  mutate?: boolean;
  allowedTools?: string[];
  allowedOutputs?: Array<Record<string, unknown>>;
}

/**
 * Read-only audit policy is enforced at the tool-action boundary. An unclassified
 * tool or any edit/command class is denied when a scheduled job requires
 * read-only workspace access; read-only tools remain available.
 */
function scheduledReadOnlyDecision(
  policy: ScheduledExecutionPolicy | undefined,
  input: { tool: string },
): { allowed: boolean; reason?: string } {
  if (!policy || policy.workspaceAccess !== "read_only" || policy.mutate !== false) return { allowed: true };
  const actionClass = TOOL_TO_ACTION_CLASS[input.tool];
  // A grant may narrow the registered read-only tool set, but it cannot turn
  // an unknown or mutation-capable tool into a read-only capability by naming
  // it. Tool classification is server-owned; the signed allowlist is only an
  // additional restriction.
  if (actionClass === "read_files"
    && (policy.allowedTools === undefined || policy.allowedTools.includes(input.tool))) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: `Scheduled read-only audit policy denies tool "${input.tool}".`,
  };
}

/**
 * Bounded scheduled writes are staged and published only through Kontrol's
 * artifact publisher. The worker receives no writable checkout bind and no
 * arbitrary shell/tool authority.
 */
function scheduledBoundedWriteDecision(
  policy: ScheduledExecutionPolicy | undefined,
  input: { tool: string; path?: string },
): { allowed: boolean; reason?: string } {
  if (!policy || policy.executionMode !== "bounded_file_write") return { allowed: true };
  if (policy.workspaceAccess !== "staged_write" || policy.mutate !== true) {
    return { allowed: false, reason: "Scheduled bounded-write policy is malformed." };
  }
  if (input.tool === "staged_file_write") {
    const outputs = Array.isArray(policy.allowedOutputs) ? policy.allowedOutputs : [];
    const requested = typeof input.path === "string" ? input.path : undefined;
    const authorized = requested !== undefined && outputs.some((output) => output?.path === requested);
    return authorized
      ? { allowed: true }
      : { allowed: false, reason: `Scheduled bounded-write policy denies "${requested ?? "unknown path"}".` };
  }
  const actionClass = TOOL_TO_ACTION_CLASS[input.tool];
  if (actionClass === "read_files") return { allowed: true };
  if (input.tool === "submit_for_review" || input.tool === "await_review_feedback" || input.tool === "check_review_status") return { allowed: true };
  return {
    allowed: false,
    reason: `Scheduled bounded-write policy denies tool "${input.tool}".`,
  };
}

export function authorizeWorkSessionAction(
  workSessions: WorkSessionManager | Pick<WorkSessionManager, "get">,
  input: {
    workSessionId: string;
    tool: string;
    path?: string;
    command?: string;
    scheduledExecutionPolicy?: ScheduledExecutionPolicy;
  },
): { allowed: boolean; reason?: string } {
  const session = workSessions.get(input.workSessionId);
  if (!session) return { allowed: false, reason: "unknown work session" };

  const actionClass = TOOL_TO_ACTION_CLASS[input.tool];
  if (session.status === "cancelling") {
    if (actionClass === "await_feedback" || actionClass === "cancel") return { allowed: true };
    return { allowed: false, reason: "Work session is cancelling; worker actions are fenced until shutdown is confirmed." };
  }

  const scheduledPolicyDecision = scheduledReadOnlyDecision(input.scheduledExecutionPolicy, input);
  if (!scheduledPolicyDecision.allowed) return scheduledPolicyDecision;
  const boundedWriteDecision = scheduledBoundedWriteDecision(input.scheduledExecutionPolicy, input);
  if (!boundedWriteDecision.allowed) return boundedWriteDecision;

  if (!validWorkSessionPolicy(session.completionPolicy, session.workflowMode)) {
    if (actionClass === "cancel" || actionClass === "read_files") return { allowed: true };
    return { allowed: false, reason: "Invalid persisted work-session policy; reconcile before worker mutation." };
  }
  if (actionClass && ALWAYS_ALLOWED_ACTION_CLASSES.has(actionClass)) return { allowed: true };

  if (isTerminalWorkSessionStatus(session.status)) {
    return {
      allowed: false,
      reason: `Work session is ${session.status}; worker actions are no longer permitted.`,
    };
  }

  if (isWorkSessionReviewPending(session.status)) {
    if (actionClass === "read_files") return { allowed: true };
    return {
      allowed: false,
      reason: `Work session is ${session.status}; worker edits and commands are blocked until reviewer feedback arrives.`,
    };
  }

  if (!actionClass) {
    if (requiresReviewerApproval(session.completionPolicy)) {
      return {
        allowed: false,
        reason: `Tool ${input.tool} has no work-session action classification.`,
      };
    }
    return { allowed: true };
  }

  if (session.status !== "changes_requested" && session.status !== "resuming") return { allowed: true };

  const latestFeedback = session.latestFeedback;
  if (!latestFeedback) {
    return requiresReviewerApproval(session.completionPolicy)
      ? { allowed: false, reason: `Work session is ${session.status} but has no reviewer feedback to authorize actions.` }
      : { allowed: true };
  }

  let allowed: string[] = [];
  try {
    allowed = latestFeedback.allowedNextActionsJson
      ? (JSON.parse(latestFeedback.allowedNextActionsJson) as string[])
      : [];
  } catch {
    allowed = [];
  }

  if (allowed.length === 0) {
    // No constraint specified: default allow for non-destructive, but block
    // file edits / commands unless explicitly permitted, to honor the spirit
    // of changes_requested (the worker should be making the requested changes).
    // We allow read/await/cancel always; edits/commands require explicit allow.
    if (actionClass === "edit_files" || actionClass === "run_commands") {
      return {
        allowed: false,
        reason: `Work session is in changes_requested and no allowedNextActions permit "${actionClass}".`,
      };
    }
    return { allowed: true };
  }

  if (!allowed.includes(actionClass)) {
    return {
      allowed: false,
      reason: `Action class "${actionClass}" is not permitted by the reviewer's allowedNextActions: ${allowed.join(", ")}.`,
    };
  }

  return { allowed: true };
}
