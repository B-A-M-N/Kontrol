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
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../../db/client.js";
import { reviewBrowserTurns, reviewThreads } from "../../db/schema.js";
import { canonicalReviewerConversation } from "../target-binding.js";
import { CHATGPT_COMPOSERS } from "../chatgpt/page-readiness.js";
import type { TargetDisposition } from "../turn-types.js";
import type { ReviewTargetCoordinatorDeps, TargetStateMaps } from "./types.js";

export interface TargetDisposalRequest {
  profileId: string;
  targetId: string;
  attemptId?: string;
  disposition?: TargetDisposition;
  reason?: string;
}

/** K-151-004: only the lifecycle authority issues and records provisioning identity. */
export interface ProvisioningTargetRecord {
  provisioningId: string;
  profileId: string;
  browserGeneration: number;
  targetId: string;
  createdAt: string;
  exposureState: "unexposed" | "interactive" | "bound";
}

/** Positive current-state evidence required before closing an exposed interactive target. */
export interface BrowserSafetyObservation {
  composerEmpty: boolean;
  generationActive: boolean;
  unresolvedSubmission: boolean;
  identityMatches: boolean;
  observedAt: string;
}

/**
 * K-150-004: disposal eligibility has two explicit forms. A provisioning target
 * that was never shown to an operator needs no composer observation; an exposed
 * interactive target needs fresh positive browser evidence.
 */
export type TargetDisposalAuthority =
  | { kind: "never_exposed_provisioning_target"; provisioningIdentity: string }
  | { kind: "verified_interactive_target"; ownershipIdentity: string; currentObservation: BrowserSafetyObservation };

const TARGET_SAFETY_OBSERVATION_EXPR = `(() => {
  const vis = (e) => {
    if (!e || !e.isConnected) return false;
    const c = getComputedStyle(e);
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && c.display !== 'none' && c.visibility !== 'hidden';
  };
  const composers = new Set();
  for (const s of ${JSON.stringify(CHATGPT_COMPOSERS)}) {
    for (const e of document.querySelectorAll(s)) if (vis(e)) composers.add(e);
  }
  if (composers.size !== 1) return { ok: false, reason: 'composer_not_unique' };
  const comp = [...composers][0];
  const text = ('value' in comp && typeof comp.value === 'string') ? comp.value : (comp.innerText || '');
  const generationActive = document.querySelectorAll('[data-testid*="stop"], button[aria-label*="Stop"], button[aria-label*="stop"]').length > 0;
  return {
    ok: true,
    composerEmpty: String(text).trim().length === 0,
    generationActive,
    unresolvedSubmission: document.querySelectorAll('[data-testid*="send"][aria-disabled="true"], [data-testid*="resend"]').length > 0,
    conversationUrl: document.URL,
  };
})()`;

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
  verifySafeToClose(input: TargetDisposalRequest): Promise<{ safe: boolean; disposition: TargetDisposition; reason: string }>;
  createProvisioningTarget(input: {
    profileId: string;
    browserGeneration: number;
    targetId: string;
  }): ProvisioningTargetRecord;
  markProvisioningTargetExposed(profileId: string, targetId: string, exposureState: "interactive" | "bound"): void;
  disposeFailedProvisioningTarget(profileId: string, targetId: string, sessionId?: string, provisioningId?: string): Promise<boolean>;
  requestDisposal(input: TargetDisposalRequest): Promise<TargetDisposalDecision>;
}

export function createTargetLifecycleAuthority(
  deps: Pick<ReviewTargetCoordinatorDeps, "database" | "supervisor">,
  state: Pick<TargetStateMaps, "bindings" | "ownedTransientTargets">,
): TargetLifecycleAuthority {
  const { database, supervisor } = deps;
  const { bindings, ownedTransientTargets } = state;
  const provisioningTargets = new Map<string, ProvisioningTargetRecord>();
  const provisioningKey = (profileId: string, targetId: string) => `${profileId}:${targetId}`;

  const unsafeObservation = (): BrowserSafetyObservation => ({
    composerEmpty: false,
    generationActive: false,
    unresolvedSubmission: true,
    identityMatches: false,
    observedAt: new Date().toISOString(),
  });

  async function observeCurrentTargetSafety(profileId: string, targetId: string): Promise<BrowserSafetyObservation> {
    const chrome = supervisor.getProcess(profileId);
    if (!chrome || !targetId?.trim()) return unsafeObservation();
    let sessionId: string | undefined;
    try {
      const listed = await chrome.cdp.send<{ targetInfos?: Array<{ targetId?: string }> }>("Target.getTargets");
      const identityMatches = (listed.targetInfos ?? []).some((info) => info.targetId === targetId);
      // K-151-003: a browser-level evaluate does not prove which tab was read.
      // Attach a dedicated session, scope the evaluate to it, then detach exactly
      // that session so no other target's DOM can satisfy this observation.
      const attached = await chrome.cdp.send<{ sessionId?: string }>("Target.attachToTarget", { targetId, flatten: true });
      sessionId = typeof attached?.sessionId === "string" && attached.sessionId ? attached.sessionId : undefined;
      if (!sessionId) return unsafeObservation();
      const evaluated = await chrome.cdp.send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
        expression: TARGET_SAFETY_OBSERVATION_EXPR,
        returnByValue: true,
      }, sessionId);
      const value = evaluated?.result?.value;
      if (!value || typeof value !== "object" || Array.isArray(value)) return unsafeObservation();
      const obj = value as {
        ok?: unknown;
        composerEmpty?: unknown;
        generationActive?: unknown;
        unresolvedSubmission?: unknown;
        conversationUrl?: unknown;
      };
      if (obj.ok !== true) return unsafeObservation();
      if (
        typeof obj.composerEmpty !== "boolean"
        || typeof obj.generationActive !== "boolean"
        || typeof obj.unresolvedSubmission !== "boolean"
      ) return unsafeObservation();
      let urlMatches = true;
      const bound = [...bindings.values()].find((candidate) => candidate.targetId === targetId);
      if (bound?.conversationKey && typeof obj.conversationUrl === "string") {
        try {
          urlMatches = canonicalReviewerConversation(obj.conversationUrl).key === bound.conversationKey;
        } catch {
          urlMatches = false;
        }
      }
      return {
        composerEmpty: obj.composerEmpty === true,
        generationActive: obj.generationActive === true,
        unresolvedSubmission: obj.unresolvedSubmission === true,
        identityMatches: identityMatches && urlMatches,
        observedAt: new Date().toISOString(),
      };
    } catch {
      return unsafeObservation();
    } finally {
      if (sessionId) {
        await chrome.cdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
      }
    }
  }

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

  async function verifySafeToClose(input: TargetDisposalRequest): Promise<{
    safe: boolean;
    disposition: TargetDisposition;
    reason: string;
  }> {
    // An exposed interactive target requires fresh positive browser evidence,
    // acquired by this authority at disposal time — never caller-manufactured.
    const observation = await observeCurrentTargetSafety(input.profileId, input.targetId);
    if (
      !observation
      || !observation.composerEmpty
      || observation.generationActive
      || observation.unresolvedSubmission
      || !observation.identityMatches
    ) {
      return {
        safe: false,
        disposition: "retain_prepared_draft",
        reason: `current_state_retained:${!observation?.composerEmpty ? "composer_not_empty" : observation?.generationActive ? "generation_active" : observation?.unresolvedSubmission ? "unresolved_submission" : "identity_mismatch"}`,
      };
    }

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
      // K-150-004: a resolved CDP promise with a negative/absent result is NOT closure.
      const result = await chrome.cdp.send<{ success?: boolean }>("Target.closeTarget", { targetId });
      if (result?.success !== true) return false;
      ownedTransientTargets.get(profileId)?.delete(targetId);
      return true;
    } catch {
      return false;
    }
  }

  function createProvisioningTarget(input: {
    profileId: string;
    browserGeneration: number;
    targetId: string;
  }): ProvisioningTargetRecord {
    if (!input.profileId || !input.targetId) throw new Error("Provisioning target identity is incomplete");
    const record: ProvisioningTargetRecord = {
      provisioningId: randomUUID(),
      profileId: input.profileId,
      browserGeneration: input.browserGeneration,
      targetId: input.targetId,
      createdAt: new Date().toISOString(),
      exposureState: "unexposed",
    };
    provisioningTargets.set(provisioningKey(input.profileId, input.targetId), record);
    return { ...record };
  }

  function markProvisioningTargetExposed(profileId: string, targetId: string, exposureState: "interactive" | "bound"): void {
    const key = provisioningKey(profileId, targetId);
    const record = provisioningTargets.get(key);
    if (record) provisioningTargets.set(key, { ...record, exposureState });
  }

  async function disposeFailedProvisioningTarget(
    profileId: string,
    targetId: string,
    sessionId?: string,
    provisioningId?: string,
  ): Promise<boolean> {
    const chrome = supervisor.getProcess(profileId);
    if (!chrome || !targetId || !provisioningId) return false;
    const record = provisioningTargets.get(provisioningKey(profileId, targetId));
    // A description string is not an ownership capability: only the record
    // issued by createProvisioningTarget may authorize this destruction.
    if (!record || record.provisioningId !== provisioningId || record.exposureState !== "unexposed") return false;
    const referenced = database.sqlite.prepare(
      "select 1 from review_browser_turns where attempt_target_id = ? limit 1",
    ).get(targetId);
    if (referenced) {
      markProvisioningTargetExposed(profileId, targetId, "interactive");
      return false;
    }
    if (sessionId) {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
    }
    try {
      const result = await chrome.cdp.send<{ success?: boolean }>("Target.closeTarget", { targetId });
      if (result?.success !== true) return false;
      provisioningTargets.delete(provisioningKey(profileId, targetId));
      ownedTransientTargets.get(profileId)?.delete(targetId);
      return true;
    } catch {
      return false;
    }
  }

  async function requestDisposal(input: TargetDisposalRequest): Promise<TargetDisposalDecision> {
    // No caller-supplied authority is accepted: the lifecycle authority always
    // acquires its own current CDP evidence for the exact target it will close.
    const check = await verifySafeToClose(input);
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
    createProvisioningTarget,
    markProvisioningTargetExposed,
    disposeFailedProvisioningTarget,
    requestDisposal,
  };
}
