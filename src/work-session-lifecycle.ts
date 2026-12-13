import { requiresReviewerApproval, type CompletionPolicy } from "./work-sessions/types.js";

export type WorkSessionCompletionPolicy = CompletionPolicy;

export interface WorkSessionTerminalOutcome {
  terminal: true;
  successful: boolean;
  status: "completed" | "approved" | "rejected" | "cancelled" | "failed" | "failed_protocol";
}

/**
 * Canonical ordered list of durable lifecycle event types that can terminate a
 * logical work session. Consumed by `get_work_result`, waiters, reducers, and
 * schedulers so no consumer maintains a divergent subset (K-009).
 */
export const CANONICAL_TERMINAL_EVENT_TYPES = [
  "agent.run.approved",
  "agent.run.rejected",
  "agent.run.cancelled",
  "agent.run.failed",
  "agent.run.failed_protocol",
  "agent.run.completed",
  "review.approved",
  "review.rejected",
  "work_session.cancelled",
  "work_session.completed",
  "work_session.failed",
  "work_session.rejected",
] as const;

export const CANONICAL_TERMINAL_EVENT_TYPE_SET: ReadonlySet<string> = new Set(CANONICAL_TERMINAL_EVENT_TYPES);

/**
 * Shared authority for deciding whether a lifecycle event ends a logical
 * work session. A worker turn completing does not pass a human review barrier.
 */
export function workSessionTerminalOutcome(
  eventType: string | undefined,
  completionPolicy: WorkSessionCompletionPolicy | undefined,
): WorkSessionTerminalOutcome | undefined {
  if (!eventType) return undefined;
  if (eventType === "agent.run.completed" || eventType === "work_session.completed") {
    return requiresReviewerApproval(completionPolicy)
      ? undefined
      : { terminal: true, successful: true, status: "completed" };
  }
  if (eventType === "agent.run.approved" || eventType === "review.approved") {
    return { terminal: true, successful: true, status: "approved" };
  }
  if (eventType === "agent.run.rejected" || eventType === "review.rejected" || eventType === "work_session.rejected") {
    return { terminal: true, successful: false, status: "rejected" };
  }
  if (eventType === "agent.run.cancelled" || eventType === "work_session.cancelled") {
    return { terminal: true, successful: false, status: "cancelled" };
  }
  if (eventType === "agent.run.failed_protocol") {
    return { terminal: true, successful: false, status: "failed_protocol" };
  }
  if (eventType === "agent.run.failed" || eventType === "work_session.failed") {
    return { terminal: true, successful: false, status: "failed" };
  }
  return undefined;
}

/**
 * Fallback terminal-outcome derivation from persisted work-session status when
 * a session reached a terminal state (e.g., cancelled prior to run dispatch)
 * so projections never report `{ terminal: false, status: "cancelled" }`.
 */
export function workSessionTerminalOutcomeFromStatus(
  status: string | undefined,
  completionPolicy: WorkSessionCompletionPolicy | undefined,
): WorkSessionTerminalOutcome | undefined {
  if (!status) return undefined;
  if (status === "approved") return { terminal: true, successful: true, status: "approved" };
  if (status === "rejected") return { terminal: true, successful: false, status: "rejected" };
  if (status === "cancelled") return { terminal: true, successful: false, status: "cancelled" };
  if (status === "failed_protocol") return { terminal: true, successful: false, status: "failed_protocol" };
  if (status === "failed") return { terminal: true, successful: false, status: "failed" };
  if (status === "completed") {
    return requiresReviewerApproval(completionPolicy)
      ? undefined
      : { terminal: true, successful: true, status: "completed" };
  }
  return undefined;
}
