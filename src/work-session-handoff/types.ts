/** Types for the ACP work-session handoff domain (worker reassignment). */

export interface WorkSessionHandoffRequest {
  sessionId: string;
  /** Destination by routing name. Exactly one of toAgent / toAgentId is required. */
  toAgent?: string;
  /** Destination by durable registered-agent ID (preferred authority). */
  toAgentId?: string;
  reason?: string;
  /**
   * Logical-operation key. A retry with the same key for the same session
   * returns the original transfer and never creates another event/attempt.
   */
  idempotencyKey?: string;
}

export type WorkSessionHandoffFailureCode =
  | "session_not_found"
  | "session_cancelling"
  | "session_terminal"
  | "destination_required"
  | "destination_unavailable"
  | "no_correlated_run"
  | "handoff_in_progress"
  | "handoff_too_late";

export type WorkSessionHandoffResult =
  | {
    ok: true;
    sessionId: string;
    fromAgent?: string;
    toAgent: string;
    toAgentId?: string;
    status: "requested" | "unchanged";
    transferId?: string;
    /** True when an earlier call with the same idempotencyKey was returned. */
    replayed?: boolean;
  }
  | { ok: false; code: WorkSessionHandoffFailureCode; message: string };
