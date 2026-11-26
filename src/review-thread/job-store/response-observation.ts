/**
 * Bounded, lease-fenced partial assistant response observations for active
 * browser review turns.
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../../db/client.js";
import { reviewBrowserTurns } from "../../db/schema.js";
import {
  PARTIAL_OBSERVATION_PREFIX_LIMIT,
  sha256,
  type PartialObservationInput,
} from "./types.js";

export function createResponseObservationStore(database: DatabaseHandle) {
  return {
    recordPartialObservation(input: PartialObservationInput): { seq: number; changed: boolean; sha256: string } {
      if (input.textPrefix.length > PARTIAL_OBSERVATION_PREFIX_LIMIT) {
        throw new Error(`Partial observation exceeds the ${PARTIAL_OBSERVATION_PREFIX_LIMIT}-character bound.`);
      }
      if (!/^[0-9a-f]{64}$/.test(input.textSha256)) {
        throw new Error("Partial observation digest must be a 64-character lowercase hex digest.");
      }
      if (sha256(input.textPrefix) !== input.textSha256) {
        throw new Error("Partial observation digest does not cover the persisted prefix.");
      }
      const provenance = input.provenance?.trim() ? input.provenance.trim().slice(0, 64) : "chatgpt-dom";
      const now = new Date().toISOString();
      return database.sqlite.transaction(() => {
        const row = database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, input.attemptId)).get();
        if (!row) throw new Error("Unknown reviewer attempt.");
        if (row.profileId !== input.profileId || row.browserGeneration !== input.browserGeneration
          || !row.leaseTokenSha256 || row.leaseTokenSha256 !== sha256(input.leaseToken)
          || !row.leaseExpiresAt || row.leaseExpiresAt <= now) {
          throw new Error("Partial observation was fenced: lease mismatch, generation mismatch, or expiry.");
        }
        if (!["prompt_accepted", "model_generating", "generation_finished", "awaiting_feedback"].includes(row.state)) {
          throw new Error(`Partial observation is only recorded during an active generation (state ${row.state}).`);
        }
        const latest = database.sqlite.prepare(`select seq, text_sha256 as textSha256
          from review_browser_partial_observations where attempt_id = ? order by seq desc limit 1`)
          .get(input.attemptId) as { seq: number; textSha256: string } | undefined;
        if (latest && latest.textSha256 === input.textSha256) {
          return { seq: latest.seq, changed: false, sha256: input.textSha256 };
        }
        const seq = (latest?.seq ?? 0) + 1;
        database.sqlite.prepare(`insert into review_browser_partial_observations
          (attempt_id, seq, text_sha256, text_prefix, captured_at, provenance) values (?, ?, ?, ?, ?, ?)`)
          .run(input.attemptId, seq, input.textSha256, input.textPrefix, now, provenance);
        database.db.update(reviewBrowserTurns).set({ lastProgressAt: now }).where(and(
          eq(reviewBrowserTurns.id, input.attemptId),
          eq(reviewBrowserTurns.leaseTokenSha256, row.leaseTokenSha256),
        )).run();
        return { seq, changed: true, sha256: input.textSha256 };
      })();
    },
  };
}
