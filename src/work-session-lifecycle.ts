import { isTerminalWorkSessionStatus, requiresReviewerApproval, validWorkSessionPolicy, type CompletionPolicy, type WorkSession } from "./work-sessions/types.js";
import type { EventStore } from "./event-log.js";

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

/**
 * Logical settlement is independent of a caller's event cursor. A finished
 * attempt alone cannot settle a session parked on review or a sleeping reply.
 * The indexed latest applicable lifecycle evidence is only a consistency
 * check against the durable session status, never authority to approve.
 */
export function resolveLogicalTerminalOutcome(
  session: Pick<WorkSession, "id" | "status" | "completionPolicy" | "workflowMode" | "latestSubmission">,
  events: Pick<EventStore, "getLatestEventByTypesForSession" | "getEventsForSession">,
) {
  if (!validWorkSessionPolicy(session.completionPolicy, session.workflowMode)) {
    return { terminal: false, successful: false, terminalEventType: undefined, reconciliationRequired: true };
  }
  // A direct session may voluntarily enter review. An explicit submission is
  // then a logical review obligation regardless of its original default.
  const logicalPolicy = session.latestSubmission ? "reviewer_approval_required" : session.completionPolicy;
  const durable = workSessionTerminalOutcomeFromStatus(session.status, logicalPolicy);
  const types = CANONICAL_TERMINAL_EVENT_TYPES.filter((type) =>
    Boolean(workSessionTerminalOutcome(type, logicalPolicy)));
  const latest = typeof events.getLatestEventByTypesForSession === "function"
    ? events.getLatestEventByTypesForSession(session.id, types)
    : [...events.getEventsForSession(session.id)].reverse().find((event) => types.includes(event.type as typeof types[number]));
  const observed = workSessionTerminalOutcome(latest?.type, logicalPolicy);
  const reconciliationRequired = (isTerminalWorkSessionStatus(session.status) && !durable)
    || Boolean(durable && observed && durable.status !== observed.status);
  return {
    terminal: Boolean(durable),
    successful: reconciliationRequired ? false : durable?.successful,
    terminalEventType: durable && observed?.status === durable.status ? latest?.type : undefined,
    reconciliationRequired,
  };
}
