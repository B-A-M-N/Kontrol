/**
 * Durable outbox claims: enqueue ready continuations for this dispatcher.
 */
import { DEFAULT_CLAIM_LEASE_MS } from "../continuation.js";
import type { DispatchContext } from "./dispatch-context.js";

import type { Continuation } from "../continuation.js";
import type { DispatchOutboxEvent } from "../dispatch-outbox.js";

import { isMigrationConflictBlocked } from "../mcp-origin/migration-conflicts.js";
import { evaluateAdmissionExecutionEligibility } from "../mcp-origin/admission-reservations.js";

/** Durable outbox claims: enqueue ready continuations for this dispatcher. */

export function enqueueReadyContinuations(ctx: DispatchContext): void {
  const outbox = ctx.config.dispatchOutbox;
  if (!outbox) return;
  for (const cont of ctx.config.continuationManager.listPending()) {
    // Corrective Review 95884e88 Item 2: Never backfill outbox rows for
    // quarantined migration-conflict continuations or conflicted sessions.
    if (cont.migrationConflictGroup) continue;
    if (ctx.config.db && isMigrationConflictBlocked(ctx.config.db, { sessionId: cont.sessionId, continuationId: cont.id })) {
      continue;
    }
    if (ctx.config.db && !evaluateAdmissionExecutionEligibility(ctx.config.db, cont.sessionId).allowed) {
      continue;
    }
    if (!outbox.hasLogical("continuation.ready", cont.id, cont.reviewEpoch)) {
      outbox.enqueue({
        eventType: "continuation.ready",
        aggregateId: cont.id,
        aggregateRevision: cont.reviewEpoch,
        payload: {
          sessionId: cont.sessionId,
          continuationId: cont.id,
          revision: cont.reviewEpoch,
        },
      });
      continue;
    }
    // Corrective Review E: If a pending non-quarantined, non-mcp_origin
    // continuation somehow has only a prematurely completed outbox row (e.g.
    // from an older build before the claimed-release fix), reopen it to pending
    // without touching dead_lettered rows.
    if (cont.targetKind === "legacy_unknown" || cont.targetKind === "mcp_origin") continue;
    const existing = outbox.listByAggregate(cont.id).find(
      (ev) => ev.eventType === "continuation.ready" && ev.aggregateRevision === cont.reviewEpoch,
    );
    if (existing && existing.status === "completed" && ctx.config.db) {
      const nowIso = new Date().toISOString();
      ctx.config.db.sqlite.prepare(`
        update dispatch_outbox
           set status = 'pending',
               available_at = ?,
               completed_at = null,
               claimed_by = null,
               claim_expires_at = null,
               claim_token = null
         where id = ? and status = 'completed'
      `).run(nowIso, existing.id);
    }
  }
}
