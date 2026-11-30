import { randomUUID } from "node:crypto";
import type { DatabaseHandle } from "./db/client.js";

export type ApprovalPresentationState =
  | "pending"
  | "delivery_pending"
  | "presented"
  | "acknowledged"
  | "decision_committed"
  | "expired"
  | "presentation_unavailable";

export type ApprovalPresentationFailureReason =
  | "missing"
  | "stale"
  | "unauthorized"
  | "unpresented";

export interface ApprovalPresentation {
  approvalId: string;
  state: ApprovalPresentationState;
  deliveryCorrelationId?: string;
  deliveryRequestedAt?: string;
  presentedAt?: string;
  presentationCorrelationId?: string;
  uiGeneration?: string;
  reviewerContextId?: string;
  acknowledgedAt?: string;
  decisionCommittedAt?: string;
  expiredAt?: string;
  unavailableReason?: string;
  /** K-004: recovery lifecycle. When the alternative owner surface has been
   * requested for this approval, and until when fresh delivery correlations
   * may re-drive presentation. */
  alternativeSurfaceRequestedAt?: string;
  alternativeSurfaceRequestedReason?: string;
  recoveryDeadlineAt?: string;
  recoveryAttempts?: number;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalPresentationAttemptInput {
  approvalId: string;
  workspaceSessionId: string;
  reviewerContextId: string;
  uiGeneration: string;
  deliveryCorrelationId: string;
}

export interface ApprovalAcknowledgementAttemptInput extends ApprovalPresentationAttemptInput {
  presentationCorrelationId: string;
}

export type ApprovalPresentationResult =
  | { ok: true; presentation: ApprovalPresentation; duplicate?: boolean }
  | {
    ok: false;
    reason: ApprovalPresentationFailureReason;
    message: string;
    presentation?: ApprovalPresentation;
  };

export interface ApprovalPresentationDiagnostics {
  totalRows: number;
  states: Record<ApprovalPresentationState, number>;
  acknowledgementAttempts: {
    missing: number;
    stale: number;
    unauthorized: number;
    unpresented: number;
  };
}

interface ApprovalPresentationRow {
  approval_id: string;
  state: string;
  delivery_correlation_id: string | null;
  delivery_requested_at: string | null;
  presented_at: string | null;
  presentation_correlation_id: string | null;
  ui_generation: string | null;
  reviewer_context_id: string | null;
  acknowledged_at: string | null;
  decision_committed_at: string | null;
  expired_at: string | null;
  unavailable_reason: string | null;
  alternative_surface_requested_at: string | null;
  alternative_surface_requested_reason: string | null;
  recovery_deadline_at: string | null;
  recovery_attempts: number | null;
  missing_attempts: number;
  stale_attempts: number;
  unauthorized_attempts: number;
  unpresented_attempts: number;
  created_at: string;
  updated_at: string;
}

interface ApprovalScopeRow {
  id: string;
  workspace_session_id: string;
}

export interface ApprovalPresentationStore {
  get(approvalId: string): ApprovalPresentation | undefined;
  markDeliveryPending(approvalId: string, workspaceSessionId?: string): ApprovalPresentation | undefined;
  reportPresented(input: ApprovalPresentationAttemptInput): ApprovalPresentationResult;
  acknowledge(input: ApprovalAcknowledgementAttemptInput): ApprovalPresentationResult;
  recordAcknowledgementAttempt(approvalId: string, reason: ApprovalPresentationFailureReason): void;
  commitDecision(approvalId: string): ApprovalPresentation | undefined;
  expire(approvalId: string): ApprovalPresentation | undefined;
  markUnavailable(approvalId: string, reason: string): ApprovalPresentation | undefined;
  /**
   * K-004: request the independent owner approval surface for an approval
   * whose presentation is failing. A failed presentation attempt never
   * invalidates the pending approval; this records the recovery transition
   * and arms a bounded recovery deadline. The original approval expiry is
   * unchanged — a renderer failure never extends the authorization window.
   */
  requestAlternativeSurface(approvalId: string, reason: string, recoveryDeadline: string): ApprovalPresentation | undefined;
  /**
   * K-004: mint a FRESH delivery correlation for an approval whose previous
   * presentation attempt failed. Old cards (previous presentation/ui
   * generation) lose decision authority because the new correlation no
   * longer matches their receipts. Callable from delivery_pending AND
   * presentation_unavailable; never from a terminal decision state.
   */
  redriveDelivery(approvalId: string, workspaceSessionId?: string): ApprovalPresentation | undefined;
  /** Bounded batch: presentations awaiting recovery past their deadline. */
  listRecoveryDue(now: string, limit: number): ApprovalPresentation[];
  /**
   * A-003: atomically advance a due presentation-recovery deadline so a
   * single due record cannot be re-driven by every maintenance scan.
   * Returns false when another scan already claimed the record.
   */
  advanceRecoveryDeadline(approvalId: string, nextDeadline: string): boolean;
  diagnostics(): ApprovalPresentationDiagnostics;
}

const PRESENTATION_STATES: ApprovalPresentationState[] = [
  "pending",
  "delivery_pending",
  "presented",
  "acknowledged",
  "decision_committed",
  "expired",
  "presentation_unavailable",
];

/** K-004: bounded interval before a failing presentation is re-driven. */
export const PRESENTATION_RECOVERY_INTERVAL_MS = 60_000;

export function createApprovalPresentationStore(database: DatabaseHandle): ApprovalPresentationStore {
  let missingAcknowledgementAttempts = 0;

  function rowToPresentation(row: ApprovalPresentationRow): ApprovalPresentation {
    return {
      approvalId: row.approval_id,
      state: row.state as ApprovalPresentationState,
      deliveryCorrelationId: row.delivery_correlation_id ?? undefined,
      deliveryRequestedAt: row.delivery_requested_at ?? undefined,
      presentedAt: row.presented_at ?? undefined,
      presentationCorrelationId: row.presentation_correlation_id ?? undefined,
      uiGeneration: row.ui_generation ?? undefined,
      reviewerContextId: row.reviewer_context_id ?? undefined,
      acknowledgedAt: row.acknowledged_at ?? undefined,
      decisionCommittedAt: row.decision_committed_at ?? undefined,
      expiredAt: row.expired_at ?? undefined,
      unavailableReason: row.unavailable_reason ?? undefined,
      alternativeSurfaceRequestedAt: row.alternative_surface_requested_at ?? undefined,
      alternativeSurfaceRequestedReason: row.alternative_surface_requested_reason ?? undefined,
      recoveryDeadlineAt: row.recovery_deadline_at ?? undefined,
      recoveryAttempts: row.recovery_attempts ?? 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function selectPresentation(approvalId: string): ApprovalPresentationRow | undefined {
    return database.sqlite
      .prepare("select * from approval_presentations where approval_id = ?")
      .get(approvalId) as ApprovalPresentationRow | undefined;
  }

  function selectApprovalScope(approvalId: string): ApprovalScopeRow | undefined {
    return database.sqlite
      .prepare("select id, workspace_session_id from approval_requests where id = ?")
      .get(approvalId) as ApprovalScopeRow | undefined;
  }

  function ensurePresentation(approvalId: string): ApprovalPresentationRow | undefined {
    const approval = selectApprovalScope(approvalId);
    if (!approval) return undefined;
    const now = new Date().toISOString();
    database.sqlite
      .prepare(`
        insert or ignore into approval_presentations (
          approval_id, state, created_at, updated_at
        ) values (?, 'pending', ?, ?)
      `)
      .run(approvalId, now, now);
    return selectPresentation(approvalId);
  }

  function incrementAcknowledgementAttempt(
    approvalId: string,
    reason: ApprovalPresentationFailureReason,
  ): void {
    if (reason === "missing") {
      missingAcknowledgementAttempts += 1;
      return;
    }
    const column = reason === "stale"
      ? "stale_attempts"
      : reason === "unauthorized"
        ? "unauthorized_attempts"
        : "unpresented_attempts";
    database.sqlite
      .prepare(`update approval_presentations set ${column} = ${column} + 1, updated_at = ? where approval_id = ?`)
      .run(new Date().toISOString(), approvalId);
  }

  function failure(
    reason: ApprovalPresentationFailureReason,
    message: string,
    presentation?: ApprovalPresentation,
  ): ApprovalPresentationResult {
    return { ok: false, reason, message, presentation };
  }

  function get(approvalId: string): ApprovalPresentation | undefined {
    const row = selectPresentation(approvalId);
    return row ? rowToPresentation(row) : undefined;
  }

  function markDeliveryPending(approvalId: string, workspaceSessionId?: string): ApprovalPresentation | undefined {
    const approval = selectApprovalScope(approvalId);
    if (!approval || (workspaceSessionId && approval.workspace_session_id !== workspaceSessionId)) return undefined;
    const row = ensurePresentation(approvalId);
    if (!row) return undefined;
    if (row.state !== "pending") return rowToPresentation(row);
    const now = new Date().toISOString();
    const deliveryCorrelationId = `apd_${randomUUID()}`;
    database.sqlite
      .prepare(`
        update approval_presentations
        set state = 'delivery_pending',
            delivery_correlation_id = ?,
            delivery_requested_at = ?,
            updated_at = ?
        where approval_id = ? and state = 'pending'
      `)
      .run(deliveryCorrelationId, now, now, approvalId);
    return get(approvalId);
  }

  /**
   * K-004 recovery re-drive: mint a FRESH delivery correlation from a failed
   * presentation attempt. Transitions delivery_failed /
   * presentation_unavailable back to delivery_pending with a new
   * correlation; previously reported/acknowledged receipts no longer match
   * (stale) so old cards lose decision authority. Terminal states
   * (decision_committed, expired) are never re-driven.
   */
  function redriveDelivery(approvalId: string, workspaceSessionId?: string): ApprovalPresentation | undefined {
    const approval = selectApprovalScope(approvalId);
    if (!approval || (workspaceSessionId && approval.workspace_session_id !== workspaceSessionId)) return undefined;
    const row = ensurePresentation(approvalId);
    if (!row) return undefined;
    if (row.state === "decision_committed" || row.state === "expired") return rowToPresentation(row);
    const now = new Date().toISOString();
    const deliveryCorrelationId = `apd_${randomUUID()}`;
    database.sqlite
      .prepare(`
        update approval_presentations
        set state = 'delivery_pending',
            delivery_correlation_id = ?,
            delivery_requested_at = ?,
            acknowledged_at = null,
            updated_at = ?,
            recovery_attempts = recovery_attempts + 1
        where approval_id = ? and state in ('delivery_pending', 'presentation_unavailable')
      `)
      .run(deliveryCorrelationId, now, now, approvalId);
    return get(approvalId);
  }

  function requestAlternativeSurface(approvalId: string, reason: string, recoveryDeadline: string): ApprovalPresentation | undefined {
    const row = ensurePresentation(approvalId);
    if (!row) return undefined;
    if (row.state === "decision_committed" || row.state === "expired") return rowToPresentation(row);
    const now = new Date().toISOString();
    database.sqlite
      .prepare(`
        update approval_presentations
        set alternative_surface_requested_at = ?,
            alternative_surface_requested_reason = ?,
            recovery_deadline_at = ?,
            updated_at = ?
        where approval_id = ? and state not in ('decision_committed', 'expired')
      `)
      .run(now, reason, recoveryDeadline, now, approvalId);
    return get(approvalId);
  }

  /**
   * A-003: after a recovery attempt claims a record, atomically advance its
   * presentation deadline so the SAME due record cannot be re-driven by the
   * next maintenance scan. The deadline moves forward by the bounded
   * backoff interval and never past the approval's own expiry; the caller
   * re-arms a fresh deadline when it actually re-drives delivery.
   */
  function advanceRecoveryDeadline(approvalId: string, nextDeadline: string): boolean {
    const result = database.sqlite
      .prepare(`
        update approval_presentations
        set recovery_deadline_at = ?,
            updated_at = ?
        where approval_id = ?
          and state in ('delivery_pending', 'presentation_unavailable')
          and (recovery_deadline_at is null or recovery_deadline_at <= ?)
      `)
      .run(nextDeadline, new Date().toISOString(), approvalId, nextDeadline);
    return result.changes > 0;
  }

  function listRecoveryDue(now: string, limit: number): ApprovalPresentation[] {
    const rows = database.sqlite
      .prepare(`
        select p.* from approval_presentations p
        join approval_requests a on a.id = p.approval_id
        where a.status = 'pending'
          and p.state in ('delivery_pending', 'presentation_unavailable')
          and p.recovery_deadline_at is not null and p.recovery_deadline_at <= ?
        order by p.updated_at asc
        limit ?
      `)
      .all(now, limit) as ApprovalPresentationRow[];
    return rows.map(rowToPresentation);
  }

  function reportPresented(input: ApprovalPresentationAttemptInput): ApprovalPresentationResult {
    const approval = selectApprovalScope(input.approvalId);
    if (!approval) return failure("missing", `Approval ${input.approvalId} does not exist.`);
    if (approval.workspace_session_id !== input.workspaceSessionId) {
      return failure("unauthorized", `Approval ${input.approvalId} belongs to another workspace.`);
    }
    const row = ensurePresentation(input.approvalId);
    if (!row) return failure("missing", `Approval ${input.approvalId} has no presentation record.`);
    const presentation = rowToPresentation(row);
    if (presentation.reviewerContextId && presentation.reviewerContextId !== input.reviewerContextId) {
      return failure("unauthorized", `Approval ${input.approvalId} was presented to another reviewer context.`, presentation);
    }
    if (!presentation.deliveryCorrelationId || presentation.deliveryCorrelationId !== input.deliveryCorrelationId) {
      return failure("stale", `Approval ${input.approvalId} has a stale delivery correlation.`, presentation);
    }
    if (presentation.state === "decision_committed" || presentation.state === "expired") {
      return { ok: true, presentation, duplicate: true };
    }
    // K-004: a genuine presentation receipt RECOVERS from
    // presentation_unavailable — the earlier failure was a delivery problem,
    // not an authorization change. reportPresented's update statement below
    // accepts the state, so fall through instead of returning a duplicate.
    if (presentation.state === "acknowledged") {
      if (presentation.uiGeneration === input.uiGeneration) return { ok: true, presentation, duplicate: true };
    }
    if (presentation.state === "presented" && presentation.uiGeneration === input.uiGeneration) {
      return { ok: true, presentation, duplicate: true };
    }
    const now = new Date().toISOString();
    const presentationCorrelationId = `apr_${randomUUID()}`;
    database.sqlite
      .prepare(`
        update approval_presentations
        set state = 'presented',
            presented_at = ?,
            presentation_correlation_id = ?,
            ui_generation = ?,
            reviewer_context_id = ?,
            acknowledged_at = null,
            updated_at = ?
        where approval_id = ?
          and state in ('delivery_pending', 'presented', 'acknowledged', 'presentation_unavailable')
      `)
      .run(now, presentationCorrelationId, input.uiGeneration, input.reviewerContextId, now, input.approvalId);
    const updated = get(input.approvalId);
    if (!updated) return failure("missing", `Approval ${input.approvalId} has no presentation record.`);
    return { ok: true, presentation: updated };
  }

  function acknowledge(input: ApprovalAcknowledgementAttemptInput): ApprovalPresentationResult {
    const approval = selectApprovalScope(input.approvalId);
    if (!approval) {
      incrementAcknowledgementAttempt(input.approvalId, "missing");
      return failure("missing", `Approval ${input.approvalId} does not exist.`);
    }
    if (approval.workspace_session_id !== input.workspaceSessionId) {
      incrementAcknowledgementAttempt(input.approvalId, "unauthorized");
      return failure("unauthorized", `Approval ${input.approvalId} belongs to another workspace.`);
    }
    const row = ensurePresentation(input.approvalId);
    if (!row) {
      incrementAcknowledgementAttempt(input.approvalId, "missing");
      return failure("missing", `Approval ${input.approvalId} has no presentation record.`);
    }
    const presentation = rowToPresentation(row);
    if (presentation.reviewerContextId && presentation.reviewerContextId !== input.reviewerContextId) {
      incrementAcknowledgementAttempt(input.approvalId, "unauthorized");
      return failure("unauthorized", `Approval ${input.approvalId} was presented to another reviewer context.`, presentation);
    }
    if (presentation.state === "acknowledged") {
      if (
        presentation.uiGeneration === input.uiGeneration
        && presentation.presentationCorrelationId === input.presentationCorrelationId
        && presentation.deliveryCorrelationId === input.deliveryCorrelationId
      ) {
        return { ok: true, presentation, duplicate: true };
      }
      incrementAcknowledgementAttempt(input.approvalId, "stale");
      return failure("stale", `Approval ${input.approvalId} acknowledgement does not match the current presentation.`, presentation);
    }
    if (presentation.state !== "presented") {
      incrementAcknowledgementAttempt(input.approvalId, "unpresented");
      return failure("unpresented", `Approval ${input.approvalId} has not been presented for acknowledgement.`, presentation);
    }
    if (
      presentation.uiGeneration !== input.uiGeneration
      || presentation.presentationCorrelationId !== input.presentationCorrelationId
      || presentation.deliveryCorrelationId !== input.deliveryCorrelationId
    ) {
      incrementAcknowledgementAttempt(input.approvalId, "stale");
      return failure("stale", `Approval ${input.approvalId} acknowledgement does not match the current presentation.`, presentation);
    }
    const now = new Date().toISOString();
    database.sqlite
      .prepare(`
        update approval_presentations
        set state = 'acknowledged',
            acknowledged_at = ?,
            updated_at = ?
        where approval_id = ? and state = 'presented'
      `)
      .run(now, now, input.approvalId);
    const updated = get(input.approvalId);
    if (!updated) {
      incrementAcknowledgementAttempt(input.approvalId, "missing");
      return failure("missing", `Approval ${input.approvalId} has no presentation record.`);
    }
    return { ok: true, presentation: updated };
  }

  function commitDecision(approvalId: string): ApprovalPresentation | undefined {
    const row = ensurePresentation(approvalId);
    if (!row) return undefined;
    if (row.state === "expired" || row.state === "presentation_unavailable") return rowToPresentation(row);
    const now = new Date().toISOString();
    database.sqlite
      .prepare(`
        update approval_presentations
        set state = 'decision_committed',
            decision_committed_at = ?,
            updated_at = ?
        where approval_id = ?
      `)
      .run(now, now, approvalId);
    return get(approvalId);
  }

  function expire(approvalId: string): ApprovalPresentation | undefined {
    const row = ensurePresentation(approvalId);
    if (!row) return undefined;
    if (row.state === "decision_committed" || row.state === "presentation_unavailable") return rowToPresentation(row);
    const now = new Date().toISOString();
    database.sqlite
      .prepare(`
        update approval_presentations
        set state = 'expired',
            expired_at = ?,
            updated_at = ?
        where approval_id = ?
      `)
      .run(now, now, approvalId);
    return get(approvalId);
  }

  function markUnavailable(approvalId: string, reason: string): ApprovalPresentation | undefined {
    const row = ensurePresentation(approvalId);
    if (!row) return undefined;
    if (row.state === "decision_committed" || row.state === "expired") return rowToPresentation(row);
    const now = new Date().toISOString();
    // K-004: presentation_unavailable is RECOVERABLE, not terminal. Record
    // the failure and arm the bounded recovery deadline; maintenance re-drives
    // delivery with a fresh correlation (redriveDelivery) until presented or
    // the ORIGINAL approval expiry ends the window.
    database.sqlite
      .prepare(`
        update approval_presentations
        set state = 'presentation_unavailable',
            unavailable_reason = ?,
            recovery_deadline_at = ?,
            updated_at = ?
        where approval_id = ? and state not in ('decision_committed', 'expired')
      `)
      .run(reason, new Date(Date.now() + PRESENTATION_RECOVERY_INTERVAL_MS).toISOString(), now, approvalId);
    return get(approvalId);
  }

  function diagnostics(): ApprovalPresentationDiagnostics {
    const states = Object.fromEntries(PRESENTATION_STATES.map((state) => [state, 0])) as Record<ApprovalPresentationState, number>;
    let totalRows = 0;
    let stale = 0;
    let unauthorized = 0;
    let unpresented = 0;
    const rows = database.sqlite
      .prepare("select state, count(*) as count, coalesce(sum(stale_attempts), 0) as stale, coalesce(sum(unauthorized_attempts), 0) as unauthorized, coalesce(sum(unpresented_attempts), 0) as unpresented from approval_presentations group by state")
      .all() as Array<{
        state: string;
        count: number;
        stale: number;
        unauthorized: number;
        unpresented: number;
      }>;
    for (const row of rows) {
      const state = row.state as ApprovalPresentationState;
      if (state in states) states[state] = row.count;
      totalRows += row.count;
      stale += row.stale;
      unauthorized += row.unauthorized;
      unpresented += row.unpresented;
    }
    return {
      totalRows,
      states,
      acknowledgementAttempts: {
        missing: missingAcknowledgementAttempts,
        stale,
        unauthorized,
        unpresented,
      },
    };
  }

  return {
    get,
    markDeliveryPending,
    redriveDelivery,
    requestAlternativeSurface,
    listRecoveryDue,
    advanceRecoveryDeadline,
    reportPresented,
    acknowledge,
    recordAcknowledgementAttempt: incrementAcknowledgementAttempt,
    commitDecision,
    expire,
    markUnavailable,
    diagnostics,
  };
}
