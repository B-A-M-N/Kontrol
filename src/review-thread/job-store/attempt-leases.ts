/**
 * Lease renewal and phase-aware expired-attempt reconciliation for browser turns.
 *
 * K-001 recovery guarantees:
 *  - Expired `leased` or `browser_ready` turns with NO prepared draft (`draft_present = 0`
 *    and `delivery_phase != 'draft_prepared'`) are safely recovered and requeued.
 *  - Expired `browser_ready` turns WITH a prepared Kontrol draft (`draft_present = 1`
 *    or `delivery_phase = 'draft_prepared'`) transition to `blocked_browser`
 *    (`lease_expired_with_prepared_draft`) and stay fenced for explicit recovery
 *    without spawning duplicate tabs.
 *  - Expired `dispatching` turns (send boundary crossed) transition to `uncertain`
 *    (`lease_expired_after_dispatch_boundary`) pending exact reconciliation.
 */
import type { DatabaseHandle } from "../../db/client.js";
import { sha256 } from "./types.js";

export function createAttemptLeases(database: DatabaseHandle) {
  return {
    renewLease(input: {
      attemptId: string;
      leaseToken: string;
      profileId: string;
      browserGeneration: number;
      leaseMs?: number;
    }): string {
      const now = Date.now();
      const leaseMs = Math.max(30_000, Math.min(input.leaseMs ?? 5 * 60_000, 30 * 60_000));
      const expiresAt = new Date(now + leaseMs).toISOString();
      const updated = database.sqlite.prepare(`update review_browser_turns
        set lease_expires_at = ?
        where id = ? and profile_id = ? and browser_generation = ?
          and lease_token_sha256 = ? and lease_expires_at > ?
          and state in ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating')`)
        .run(expiresAt, input.attemptId, input.profileId, input.browserGeneration, sha256(input.leaseToken), new Date(now).toISOString());
      if (updated.changes !== 1) throw new Error("Browser turn lease renewal was fenced or expired.");
      return expiresAt;
    },

    reconcileExpiredAttempts(input: { now: string; limit: number }): { reconciled: number; uncertain: number; fenced: number } {
      const limit = Math.max(1, Math.min(Math.floor(input.limit), 500));
      return database.sqlite.transaction(() => {
        const rows = database.sqlite.prepare(`select id, review_message_id, state, delivery_phase, draft_present
          from review_browser_turns
          where lease_expires_at is not null and lease_expires_at <= ?
            and state in ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain')
          order by lease_expires_at, id limit ?`).all(input.now, limit) as Array<{
            id: string;
            review_message_id: string;
            state: string;
            delivery_phase: string | null;
            draft_present: number | null;
          }>;
        let reconciled = 0;
        let uncertain = 0;
        let fenced = 0;
        for (const row of rows) {
          const hasPreparedDraft = row.draft_present === 1 || row.delivery_phase === "draft_prepared";
          if ((row.state === "leased" || row.state === "browser_ready") && !hasPreparedDraft) {
            database.sqlite.prepare(`update review_browser_turns set state = 'recovered', error_code = 'lease_expired_before_dispatch',
              lease_token_sha256 = null, lease_expires_at = null where id = ? and state = ?`).run(row.id, row.state);
            database.sqlite.prepare(`update review_thread_messages set status = 'queued', revision = revision + 1, updated_at = ?
              where id = ? and status = 'presenting'`).run(input.now, row.review_message_id);
            reconciled++;
          } else if ((row.state === "leased" || row.state === "browser_ready") && hasPreparedDraft) {
            // Exact Kontrol draft was prepared before crash/expiry; preserve the
            // draft and fence against duplicate tab creation until explicitly recovered.
            database.sqlite.prepare(`update review_browser_turns set state = 'blocked_browser',
              error_code = 'lease_expired_with_prepared_draft',
              lease_token_sha256 = null, lease_expires_at = null where id = ? and state = ?`).run(row.id, row.state);
            fenced++;
          } else if (row.state === "generation_finished") {
            database.sqlite.prepare(`update review_browser_turns set state = 'awaiting_feedback',
              lease_token_sha256 = null, lease_expires_at = null where id = ? and state = 'generation_finished'`).run(row.id);
            reconciled++;
          } else if (row.state === "dispatching") {
            database.sqlite.prepare(`update review_browser_turns set state = 'uncertain',
              delivery_phase = 'acceptance_uncertain',
              error_code = 'lease_expired_after_dispatch_boundary',
              lease_token_sha256 = null, lease_expires_at = null where id = ? and state = 'dispatching'`).run(row.id);
            uncertain++;
          } else {
            database.sqlite.prepare(`update review_browser_turns set error_code = coalesce(error_code, 'lease_expired_reconciliation_required'),
              lease_token_sha256 = null, lease_expires_at = null where id = ? and state = ?`).run(row.id, row.state);
            fenced++;
          }
        }
        return { reconciled, uncertain, fenced };
      })();
    },
  };
}
