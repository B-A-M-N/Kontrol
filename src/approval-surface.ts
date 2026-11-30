/**
 * Truthful approval-surface availability projection (K-001).
 *
 * The mere existence of the approval tools (open_approval_center,
 * list_pending_approvals) proves only that Kontrol *advertises* an approval
 * surface. It does NOT prove that any host registered a renderer, mounted an
 * iframe, or delivered anything to an interactive human. This module derives
 * what the running process actually knows, from evidence sources that already
 * exist:
 *
 *   1. Durable presentation receipts (approval_presentations) — what a UI
 *      instance previously reported via report_approval_presentation.
 *   2. Recent attention-target pulses (approval-attention dispatcher
 *      refcount) — a Workspace App instance is parked in
 *      await_workspace_events RIGHT NOW for that workspace.
 *   3. Recent approval-surface observations (approval_surface_events) —
 *      bounded record of Workspace App resource loads / attention pulses per
 *      workspace, written by the server.
 *   4. The calling connection's negotiated host capabilities
 *      (nativeSurfaceCapability, clientCapabilities extensions).
 *
 * The state machine is deliberately conservative: an external host with no
 * verified UI capability NEVER reports "available" — at best
 * "registered_unverified" (renderer advertised but never observed) or
 * "unknown" (no evidence either way). Only a recent presentation receipt or
 * a live attention target can raise the state.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseHandle } from "./db/client.js";

export type ApprovalSurfaceState =
  | "available"
  | "registered_unverified"
  | "delivery_pending"
  | "presentation_confirmed"
  | "unavailable"
  | "unknown";
export interface ApprovalSurfaceEvidence {
  /** Renderer metadata is attached to the approval response. */
  rendererAdvertised: boolean;
  /** A presentation receipt exists for this approval (any state). */
  presentationReceipt?: { state: string; updatedAt?: string };
  /** A UI target is actively long-polling this workspace right now. */
  attentionTargetActive: boolean;
  /** Recent observed Workspace App activity for this workspace. */
  recentSurfaceObservationAt?: string;
  /** The calling connection negotiated a UI-rendering capability. */
  hostUiCapability: boolean;
}

export interface ApprovalSurfaceProjection {
  state: ApprovalSurfaceState;
  /** Human/model-facing reason; every state names what it knows and lacks. */
  reason: string;
  /** True only when the state itself warrants immediate human escalation. */
  requiresOperatorEscalation: boolean;
  /** Actionable recovery instruction when the surface is not available. */
  recovery?: string;
}

/** Recency window for "a UI instance was recently demonstrably active". */
export const APPROVAL_SURFACE_RECENCY_MS = 5 * 60_000;

/**
 * Project the approval surface state from evidence. Never assumes a renderer
 * is mounted; "available" requires positive evidence of a reachable UI
 * target or a confirmed presentation receipt.
 */
export function projectApprovalSurfaceState(
  evidence: ApprovalSurfaceEvidence,
  now: number = Date.now(),
): ApprovalSurfaceProjection {
  const observationRecent = Boolean(
    evidence.recentSurfaceObservationAt
      && Number.isFinite(Date.parse(evidence.recentSurfaceObservationAt))
      && now - Date.parse(evidence.recentSurfaceObservationAt) <= APPROVAL_SURFACE_RECENCY_MS,
  );
  const receipt = evidence.presentationReceipt;
  const receiptState = receipt?.state;

  // A durable presented/acknowledged receipt is the strongest signal: a real
  // UI instance reported visibility for THIS approval.
  if (receiptState === "presented" || receiptState === "acknowledged" || receiptState === "decision_committed") {
    return {
      state: "presentation_confirmed",
      reason: "A UI instance reported the approval card as presented in this approval's durable presentation record.",
      requiresOperatorEscalation: false,
    };
  }

  // A live attention target means a Workspace App instance is parked in
  // await_workspace_events for this workspace right now: reachable surface.
  if (evidence.attentionTargetActive) {
    return {
      state: "available",
      reason: "An authenticated reviewer UI is actively waiting on workspace events for this workspace, so approval attention delivery has a live target.",
      requiresOperatorEscalation: false,
    };
  }

  // Renderer advertised but never observed mounted/reported by anyone.
  if (evidence.rendererAdvertised && !evidence.hostUiCapability && !observationRecent) {
    return {
      state: "registered_unverified",
      reason: "Kontrol advertised approval renderer metadata, but no UI instance has reported presenting this approval and the calling host has not verified renderer capabilities.",
      requiresOperatorEscalation: false,
      recovery: "Call open_approval_center to render the workspace approval center explicitly; if no iframe appears, use the owner approval fallback (`kontrol approvals list` / the local /api/owner/approvals surface) to decide this approval.",
    };
  }

  if (evidence.rendererAdvertised && evidence.hostUiCapability) {
    return {
      state: "delivery_pending",
      reason: "The calling host declared UI capabilities, but no presentation receipt has confirmed the card was mounted yet.",
      requiresOperatorEscalation: false,
      recovery: "If no approval card appears, call open_approval_center; the same durable approval remains actionable there.",
    };
  }

  if (observationRecent) {
    return {
      state: "available",
      reason: "A Workspace App instance recently loaded this workspace's app surface, so approval delivery has a recently observed target.",
      requiresOperatorEscalation: false,
    };
  }

  if (!evidence.rendererAdvertised && !evidence.hostUiCapability && !observationRecent) {
    return {
      state: "unknown",
      reason: "No approval renderer evidence exists for this connection and no recent Workspace App activity was observed for this workspace.",
      requiresOperatorEscalation: false,
      recovery: "Call open_approval_center to render the approval center explicitly, or use the owner approval fallback to decide the approval out-of-band.",
    };
  }

  return {
    state: "unknown",
    reason: "Approval surface availability could not be established from current evidence.",
    requiresOperatorEscalation: false,
    recovery: "Call open_approval_center, or use the owner approval fallback, to reach the pending approval.",
  };
}

/**
 * Convenience projection used by approval tools and diagnostics: combines the
 * per-approval evidence into one state plus a reason string.
 */
export function approvalSurfaceSummary(projection: ApprovalSurfaceProjection): string {
  return projection.recovery
    ? `${projection.state}: ${projection.reason} Recovery: ${projection.recovery}`
    : `${projection.state}: ${projection.reason}`;
}

/** K17-005: authenticated observation scope for one surface observation. */
export interface ApprovalSurfaceObservationScope {
  authenticatedPrincipalId?: string;
  reviewerContextId?: string;
  surfaceInstanceId?: string;
  connectionGeneration?: string;
}

export interface ApprovalSurfaceEventStore {
  /**
   * Record one bounded observation of Workspace App activity. A-001 kinds:
   * - renderer_requested: Kontrol advertised the renderer (an app-tools call
   *   or an app resource response). NEVER positive UI evidence by itself.
   * - app_connected: an authenticated app instance is long-polling workspace
   *   events right now (the only current-reachability signal).
   * - attention_event_committed: delivery-attempt evidence only.
   *
   * K17-005: observations carry the authenticated scope so a workspace-wide
   * positive observation can never substitute for proof that the exact
   * conversation-bound surface instance is reachable.
   */
  record(workspaceSessionId: string, kind: "attention_target_active" | "renderer_requested" | "app_connected" | "attention_event_committed", scope?: ApprovalSurfaceObservationScope): void;
  /** Most recent observation for a workspace, if any. */
  latest(workspaceSessionId: string): { kind: string; observedAt: string } | undefined;
  /** Most recent CURRENT-REACHABILITY observation (live target or connected app). */
  latestPositive(workspaceSessionId: string): string | undefined;
  /**
   * K17-005: most recent CURRENT-REACHABILITY observation whose scope
   * matches the requested reviewer context (exact matching when the
   * approval has a conversation-bound owner).
   */
  latestPositiveForReviewerContext(workspaceSessionId: string, reviewerContextId: string): string | undefined;
  /** Bounded pruning: drop observations older than the retention window. */
  prune(olderThan: string): number;
}

/**
 * Durable, bounded record of observed Workspace App surface activity per
 * workspace. Rows are tiny and pruned by maintenance; this is evidence, not
 * authority — it never grants decisions.
 */
export function createApprovalSurfaceEventStore(database: DatabaseHandle): ApprovalSurfaceEventStore {
  const insert = database.sqlite.prepare(
    `insert or replace into approval_surface_events
      (id, workspace_session_id, kind, observed_at, authenticated_principal_id, reviewer_context_id, surface_instance_id, connection_generation)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const latest = database.sqlite.prepare(
    "select kind, observed_at from approval_surface_events where workspace_session_id = ? order by observed_at desc limit 1",
  );
  /** A-001: current-reachability kinds only. A renderer_requested row says
   * Kontrol ADVERTISED a renderer; it does not say any host mounted one, so
   * it never raises the projection above registered_unverified. A live
   * attention target (attention_target_active / app_connected) means an
   * authenticated app instance is polling right now. */
  const latestPositive = database.sqlite.prepare(
    `select observed_at from approval_surface_events
     where workspace_session_id = ? and kind in ('attention_target_active', 'app_connected')
     order by observed_at desc limit 1`,
  );
  /** K17-005: reachability scoped to the exact reviewer context when known. */
  const latestPositiveScoped = database.sqlite.prepare(
    `select observed_at from approval_surface_events
     where workspace_session_id = ? and kind in ('attention_target_active', 'app_connected')
       and reviewer_context_id = ?
     order by observed_at desc limit 1`,
  );
  const pruneStmt = database.sqlite.prepare(
    "delete from approval_surface_events where observed_at < ?",
  );
  return {
    record(workspaceSessionId, kind, scope) {
      insert.run(
        `ase_${randomUUID()}`,
        workspaceSessionId,
        kind,
        new Date().toISOString(),
        scope?.authenticatedPrincipalId ?? null,
        scope?.reviewerContextId ?? null,
        scope?.surfaceInstanceId ?? null,
        scope?.connectionGeneration ?? null,
      );
    },
    latest(workspaceSessionId) {
      const row = latest.get(workspaceSessionId) as { kind: string; observed_at: string } | undefined;
      return row ? { kind: row.kind, observedAt: row.observed_at } : undefined;
    },
    latestPositive(workspaceSessionId) {
      const row = latestPositive.get(workspaceSessionId) as { observed_at: string } | undefined;
      return row?.observed_at;
    },
    latestPositiveForReviewerContext(workspaceSessionId, reviewerContextId) {
      const row = latestPositiveScoped.get(workspaceSessionId, reviewerContextId) as { observed_at: string } | undefined;
      return row?.observed_at;
    },
    prune(olderThan) {
      return pruneStmt.run(olderThan).changes;
    },
  };
}
