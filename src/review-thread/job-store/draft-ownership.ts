/**
 * Durable composer-draft ownership & profile-level repeated conflict
 * projection (Section 4, B-007/B-008).
 *
 * Strictly uses persisted `review_browser_turns` and `review_routes` rows —
 * never infers ownership or supersession from raw composer text alone.
 */
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../../db/client.js";
import { reviewBrowserTurns, reviewRoutes, reviewThreads } from "../../db/schema.js";
import type { ComposerDraftObservation, DraftOwnerState } from "../../review-browser/turn-types.js";
import { ACTIVE_TURN_STATES } from "./types.js";

export interface ResolvedDraftOwnership {
  ownerState: DraftOwnerState;
  ownerAttemptId?: string;
  ownerThreadId?: string;
  ownerRouteId?: string;
  ownerAttemptStatus?: string;
}

export interface ProfileDraftConflictProjection {
  hasRepeatedConflict: boolean;
  conflictCount: number;
  observedDraftSha256?: string;
  observedDraftKind?: string;
  observedDraftAttemptId?: string;
  observedDraftOwnerState?: DraftOwnerState;
  latestBlockedAttemptId?: string;
}

const ACTIVE_NON_UNCERTAIN_STATES = new Set<string>(
  ACTIVE_TURN_STATES.filter((s) => s !== "uncertain"),
);

export function resolveObservedDraftOwnership(
  database: DatabaseHandle,
  input: {
    currentAttemptId: string;
    profileId: string;
    observedDraft: ComposerDraftObservation;
  },
): ResolvedDraftOwnership {
  const { observedDraft } = input;
  if (observedDraft.kind === "foreign_draft") {
    return { ownerState: "foreign_human" };
  }
  if (observedDraft.kind === "empty" || observedDraft.kind === "unavailable") {
    return { ownerState: "unknown" };
  }
  if (observedDraft.kind === "expected_draft") {
    const cur = database.db
      .select()
      .from(reviewBrowserTurns)
      .where(eq(reviewBrowserTurns.id, input.currentAttemptId))
      .get();
    if (cur?.state === "uncertain") {
      return {
        ownerState: "current_uncertain",
        ownerAttemptId: cur.id,
        ownerThreadId: cur.reviewThreadId,
        ownerAttemptStatus: cur.state,
      };
    }
    return {
      ownerState: "current_active",
      ownerAttemptId: input.currentAttemptId,
      ...(cur ? { ownerThreadId: cur.reviewThreadId, ownerAttemptStatus: cur.state } : {}),
    };
  }

  // `other_kontrol_draft`: resolve durable owner by exact attemptId first, then by exact prompt/draft digest on this profile.
  let ownerRow: typeof reviewBrowserTurns.$inferSelect | undefined;
  if (observedDraft.observedAttemptId) {
    ownerRow = database.db
      .select()
      .from(reviewBrowserTurns)
      .where(eq(reviewBrowserTurns.id, observedDraft.observedAttemptId))
      .get();
  }
  if (!ownerRow && observedDraft.observedSha256) {
    const match = database.sqlite.prepare(`
      select id from review_browser_turns
       where profile_id = ?
         and (prompt_sha256 = ? or draft_sha256 = ?)
         and id != ?
       order by created_at desc
       limit 1
    `).get(input.profileId, observedDraft.observedSha256, observedDraft.observedSha256, input.currentAttemptId) as { id?: string } | undefined;
    if (match?.id) {
      ownerRow = database.db
        .select()
        .from(reviewBrowserTurns)
        .where(eq(reviewBrowserTurns.id, match.id))
        .get();
    }
  }

  if (!ownerRow) {
    return { ownerState: "unknown" };
  }

  const thread = database.db
    .select()
    .from(reviewThreads)
    .where(eq(reviewThreads.id, ownerRow.reviewThreadId))
    .get();
  const route = thread
    ? database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get()
    : undefined;

  let ownerState: DraftOwnerState;
  if (ownerRow.state === "uncertain") {
    ownerState = "other_uncertain";
  } else if (ACTIVE_NON_UNCERTAIN_STATES.has(ownerRow.state)) {
    ownerState = "other_active";
  } else if (
    ownerRow.state === "superseded"
    || ownerRow.state === "settled"
    || (route && route.status !== "active")
    || (thread && thread.status !== "active")
  ) {
    ownerState = "superseded";
  } else if (ownerRow.state === "failed" || ownerRow.state === "blocked_browser" || ownerRow.state === "recovered") {
    ownerState = "abandoned";
  } else {
    ownerState = "unknown";
  }

  return {
    ownerState,
    ownerAttemptId: ownerRow.id,
    ownerThreadId: ownerRow.reviewThreadId,
    ...(route ? { ownerRouteId: route.id } : {}),
    ownerAttemptStatus: ownerRow.state,
  };
}

/**
 * Inspect durable `review_browser_turns` for a profile to detect repeated
 * unresolved cross-tab draft conflicts (same `observed_draft_sha256` observed
 * >= 2 times since the last successful delivery or explicit recovery on that
 * profile). Reuses existing SQLite state — zero extra background services.
 */
export function inspectProfileDraftConflict(
  database: DatabaseHandle,
  input: {
    profileId: string;
    threshold?: number;
  },
): ProfileDraftConflictProjection {
  const threshold = Math.max(2, input.threshold ?? 2);
  // Find the latest operator recovery resolution or successful submission on this profile:
  // only unresolved conflicts created AFTER that watermark count toward suspending new tabs.
  const resolutionWatermark = database.sqlite.prepare(`
    select max(r.created_at) as watermark
      from review_browser_turn_resolutions r
      join review_browser_turns t on t.id = r.attempt_id
     where t.profile_id = ?
       and r.resolution in ('prepared_draft_recovered_requeue', 'prepared_draft_retained_requeue', 'confirmed_prompt_absent_requeue')
  `).get(input.profileId) as { watermark?: string | null } | undefined;
  const watermark = resolutionWatermark?.watermark ?? undefined;

  const rows = (watermark
    ? database.sqlite.prepare(`
        select id, state, observed_draft_kind as observedDraftKind,
               observed_draft_sha256 as observedDraftSha256,
               observed_draft_attempt_id as observedDraftAttemptId,
               observed_draft_owner_state as observedDraftOwnerState
          from review_browser_turns
         where profile_id = ?
           and created_at > ?
         order by created_at desc
         limit 20
      `).all(input.profileId, watermark)
    : database.sqlite.prepare(`
        select id, state, observed_draft_kind as observedDraftKind,
               observed_draft_sha256 as observedDraftSha256,
               observed_draft_attempt_id as observedDraftAttemptId,
               observed_draft_owner_state as observedDraftOwnerState
          from review_browser_turns
         where profile_id = ?
         order by created_at desc
         limit 20
      `).all(input.profileId)) as Array<{
    id: string;
    state: string;
    observedDraftKind: string | null;
    observedDraftSha256: string | null;
    observedDraftAttemptId: string | null;
    observedDraftOwnerState: string | null;
  }>;

  const counts = new Map<string, {
    count: number;
    kind: string;
    attemptId?: string;
    ownerState?: DraftOwnerState;
    latestAttemptId: string;
  }>();

  for (const row of rows) {
    // Any successful submission or explicit operator recovery clears the prior conflict streak.
    if (["prompt_accepted", "model_generating", "generation_finished", "awaiting_feedback", "settled", "recovered"].includes(row.state)) {
      break;
    }
    if (
      row.state === "blocked_browser"
      && row.observedDraftSha256
      && (row.observedDraftKind === "other_kontrol_draft" || row.observedDraftKind === "foreign_draft")
    ) {
      const existing = counts.get(row.observedDraftSha256);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(row.observedDraftSha256, {
          count: 1,
          kind: row.observedDraftKind,
          ...(row.observedDraftAttemptId ? { attemptId: row.observedDraftAttemptId } : {}),
          ...(row.observedDraftOwnerState ? { ownerState: row.observedDraftOwnerState as DraftOwnerState } : {}),
          latestAttemptId: row.id,
        });
      }
    }
  }

  for (const [sha, entry] of counts.entries()) {
    if (entry.count >= threshold) {
      return {
        hasRepeatedConflict: true,
        conflictCount: entry.count,
        observedDraftSha256: sha,
        observedDraftKind: entry.kind,
        ...(entry.attemptId ? { observedDraftAttemptId: entry.attemptId } : {}),
        ...(entry.ownerState ? { observedDraftOwnerState: entry.ownerState } : {}),
        latestBlockedAttemptId: entry.latestAttemptId,
      };
    }
  }
  return { hasRepeatedConflict: false, conflictCount: 0 };
}
