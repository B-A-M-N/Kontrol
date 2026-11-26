/**
 * TargetLifecycleAuthority — Single disposal authority for browser targets
 * across ALL cleanup paths: normal dispatch, supervisor watchdog timeout,
 * shutdown, cancellation, recovery, settlement, and startup reconciliation
 * (K-148-006).
 *
 * Security & preservation invariants:
 * - Requires POSITIVE membership in `ownedTransientTargets` before issuing
 *   `Target.closeTarget` (deleting an ID from a set is NOT proof of ownership).
 * - Refuses closure of any target bound in memory or active in `review_threads`.
 * - Refuses closure of any target whose durable attempt row is uncertain,
 *   crossed the send boundary, carries a prepared/foreign/other-Kontrol draft,
 *   or has a non-disposable `targetDisposition`.
 * - Never closes operator-owned external browser targets unless explicitly
 *   provisioned as an owned transient tab with verified empty/disposable state.
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../../db/client.js";
import { reviewBrowserTurns, reviewThreads } from "../../db/schema.js";
import type { TargetDisposition } from "../turn-types.js";
import type { ReviewTargetCoordinatorDeps, TargetStateMaps } from "./types.js";

export interface TargetDisposalRequest {
  profileId: string;
  targetId: string;
  attemptId?: string;
  disposition?: TargetDisposition;
  reason?: string;
}

export interface TargetDisposalDecision {
  closed: boolean;
  disposition: TargetDisposition;
  reason: string;
}

const NON_DISPOSABLE_DRAFT_KINDS = new Set([
  "expected_draft",
  "other_kontrol_draft",
  "foreign_draft",
]);

export function evaluateDurableAttemptDisposition(row: {
  state: string;
  submittedAt?: string | null;
  deliveryPhase?: string | null;
  draftPresent?: number | boolean | null;
  observedDraftKind?: string | null;
  targetDisposition?: string | null;
  conversationPolicy?: string | null;
}): TargetDisposition {
  // K-149-003: Distinguish a successfully settled ephemeral review from a
  // currently uncertain or active post-boundary submission.
  const isSettled = row.state === "settled" || row.state === "feedback_committed";
  if (isSettled) {
    if (row.conversationPolicy && row.conversationPolicy !== "fresh_ephemeral") {
      return "retain_bound_conversation";
    }
    if (row.observedDraftKind === "foreign_draft" || row.targetDisposition === "retain_foreign_draft") {
      return "retain_foreign_draft";
    }
    return "dispose_owned_empty_target";
  }
  if (
    row.state === "uncertain"
    || row.state === "model_generating"
    || Boolean(row.submittedAt)
    || row.deliveryPhase === "submission_dispatched"
    || row.deliveryPhase === "acceptance_uncertain"
    || row.targetDisposition === "retain_uncertain_submission"
  ) {
    return "retain_uncertain_submission";
  }
  if (row.observedDraftKind === "foreign_draft" || row.targetDisposition === "retain_foreign_draft") {
    return "retain_foreign_draft";
  }
  if (
    Boolean(row.draftPresent)
    || (row.observedDraftKind && NON_DISPOSABLE_DRAFT_KINDS.has(row.observedDraftKind))
    || row.targetDisposition === "retain_prepared_draft"
  ) {
    return "retain_prepared_draft";
  }
  if (row.targetDisposition === "detach_operator_owned_target") {
    return "detach_operator_owned_target";
  }
  if (row.targetDisposition === "retain_bound_conversation") {
    return "retain_bound_conversation";
  }
  if (row.conversationPolicy && row.conversationPolicy !== "fresh_ephemeral") {
    return "retain_bound_conversation";
  }
  return "dispose_owned_empty_target";
}

export interface TargetLifecycleAuthority {
  evaluateDisposition(input: {
    database: DatabaseHandle;
    attemptId?: string;
    requestedDisposition?: TargetDisposition;
  }): TargetDisposition;
  verifyCurrentOwnership(profileId: string, targetId: string): { owned: boolean; reason: string };
  verifySafeToClose(input: TargetDisposalRequest): { safe: boolean; disposition: TargetDisposition; reason: string };
  disposeFailedProvisioningTarget(profileId: string, targetId: string, sessionId?: string): Promise<boolean>;
  requestDisposal(input: TargetDisposalRequest): Promise<TargetDisposalDecision>;
}

export function createTargetLifecycleAuthority(
  deps: Pick<ReviewTargetCoordinatorDeps, "database" | "supervisor">,
  state: Pick<TargetStateMaps, "bindings" | "ownedTransientTargets">,
): TargetLifecycleAuthority {
  const { database, supervisor } = deps;
  const { bindings, ownedTransientTargets } = state;

  function evaluateDisposition(input: {
    database: DatabaseHandle;
    attemptId?: string;
    requestedDisposition?: TargetDisposition;
  }): TargetDisposition {
    if (input.requestedDisposition && input.requestedDisposition !== "dispose_owned_empty_target") {
      return input.requestedDisposition;
    }
    if (input.attemptId) {
      const row = input.database.db
        .select()
        .from(reviewBrowserTurns)
        .where(eq(reviewBrowserTurns.id, input.attemptId))
        .get();
      if (row) {
        return evaluateDurableAttemptDisposition(row);
      }
    }
    return input.requestedDisposition ?? "dispose_owned_empty_target";
  }

  function verifyCurrentOwnership(profileId: string, targetId: string): { owned: boolean; reason: string } {
    if (!targetId?.trim()) {
      return { owned: false, reason: "empty_target_id" };
    }
    const ownedSet = ownedTransientTargets.get(profileId);
    if (!ownedSet || !ownedSet.has(targetId)) {
      return { owned: false, reason: "target_not_owned_transient" };
    }
    for (const bound of bindings.values()) {
      if (bound.targetId === targetId) {
        return { owned: false, reason: "target_actively_bound_in_memory" };
      }
    }
    const boundThread = database.db
      .select({ id: reviewThreads.id })
      .from(reviewThreads)
      .where(
        and(
          eq(reviewThreads.browserProfileId, profileId),
          eq(reviewThreads.browserTargetId, targetId),
          eq(reviewThreads.status, "active"),
        ),
      )
      .get();
    if (boundThread) {
      return { owned: false, reason: "target_bound_to_active_review_thread" };
    }
    return { owned: true, reason: "verified_owned_transient" };
  }

  function verifySafeToClose(input: TargetDisposalRequest): {
    safe: boolean;
    disposition: TargetDisposition;
    reason: string;
  } {
    const ownership = verifyCurrentOwnership(input.profileId, input.targetId);
    if (!ownership.owned) {
      return {
        safe: false,
        disposition: ownership.reason === "target_not_owned_transient"
          ? "detach_operator_owned_target"
          : "retain_bound_conversation",
        reason: ownership.reason,
      };
    }

    // Check explicit attemptId or any durable turn referencing this targetId on this profile.
    const disposition = evaluateDisposition({
      database,
      attemptId: input.attemptId,
      requestedDisposition: input.disposition,
    });
    if (disposition !== "dispose_owned_empty_target") {
      return { safe: false, disposition, reason: `disposition_retained:${disposition}` };
    }

    const referencingTurns = database.sqlite.prepare(`
      select id, state, submitted_at as submittedAt, delivery_phase as deliveryPhase,
             draft_present as draftPresent, observed_draft_kind as observedDraftKind,
             target_disposition as targetDisposition, conversation_policy as conversationPolicy
        from review_browser_turns
       where profile_id = ? and attempt_target_id = ?
    `).all(input.profileId, input.targetId) as Array<{
      id: string;
      state: string;
      submittedAt: string | null;
      deliveryPhase: string | null;
      draftPresent: number | null;
      observedDraftKind: string | null;
      targetDisposition: string | null;
      conversationPolicy: string | null;
    }>;

    for (const row of referencingTurns) {
      const rowDisposition = evaluateDurableAttemptDisposition(row);
      if (rowDisposition !== "dispose_owned_empty_target") {
        return {
          safe: false,
          disposition: rowDisposition,
          reason: `attempt_retained:${row.id}:${rowDisposition}`,
        };
      }
    }

    return { safe: true, disposition: "dispose_owned_empty_target", reason: "authorized_disposal" };
  }

  async function closeAuthorizedTarget(profileId: string, targetId: string): Promise<boolean> {
    const chrome = supervisor.getProcess(profileId);
    if (!chrome || !targetId) return false;
    try {
      // K-149-003: Retain ownership until Chrome positively confirms closure!
      await chrome.cdp.send("Target.closeTarget", { targetId });
      ownedTransientTargets.get(profileId)?.delete(targetId);
      return true;
    } catch {
      return false;
    }
  }

  async function disposeFailedProvisioningTarget(
    profileId: string,
    targetId: string,
    sessionId?: string,
  ): Promise<boolean> {
    const chrome = supervisor.getProcess(profileId);
    if (!chrome || !targetId) return false;
    if (sessionId) {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
    }
    try {
      await chrome.cdp.send("Target.closeTarget", { targetId });
      ownedTransientTargets.get(profileId)?.delete(targetId);
      return true;
    } catch {
      return false;
    }
  }

  async function requestDisposal(input: TargetDisposalRequest): Promise<TargetDisposalDecision> {
    const check = verifySafeToClose(input);
    if (!check.safe) {
      return { closed: false, disposition: check.disposition, reason: check.reason };
    }
    const closed = await closeAuthorizedTarget(input.profileId, input.targetId);
    return {
      closed,
      disposition: check.disposition,
      reason: closed ? "closed_owned_transient_target" : "cdp_close_failed",
    };
  }

  return {
    evaluateDisposition,
    verifyCurrentOwnership,
    verifySafeToClose,
    disposeFailedProvisioningTarget,
    requestDisposal,
  };
}
