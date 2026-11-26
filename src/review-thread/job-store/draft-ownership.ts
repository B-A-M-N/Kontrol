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

  // `other_kontrol_draft`: resolve durable owner strictly by matching profile,
  // attempt identity, AND immutable packet digest (K-148-007). Never trust an
  // extracted attempt marker across profiles or with a mismatched digest, and
  // treat multiple eligible digest-fallback rows as ambiguous rather than
  // picking the latest row.
  let ownerRow: typeof reviewBrowserTurns.$inferSelect | undefined;
  if (observedDraft.observedAttemptId) {
    const candidate = database.db
      .select()
      .from(reviewBrowserTurns)
      .where(eq(reviewBrowserTurns.id, observedDraft.observedAttemptId))
      .get();
    const profileMatches = Boolean(candidate && candidate.profileId === input.profileId);
    const digestMatches = Boolean(
      candidate
      && observedDraft.observedSha256
      && (
        candidate.promptSha256 === observedDraft.observedSha256
        || candidate.draftSha256 === observedDraft.observedSha256
      ),
    );
    if (candidate && profileMatches && digestMatches) {
      ownerRow = candidate;
    } else if (candidate) {
      // Marker claimed an attempt on another profile or with a different packet digest -> untrusted / ambiguous.
      return { ownerState: "unknown" };
    }
  }
  if (!ownerRow && observedDraft.observedSha256) {
    const matches = database.sqlite.prepare(`
      select id from review_browser_turns
       where profile_id = ?
         and (prompt_sha256 = ? or draft_sha256 = ?)
         and id != ?
       order by created_at desc
       limit 2
    `).all(
      input.profileId,
      observedDraft.observedSha256,
      observedDraft.observedSha256,
      input.currentAttemptId,
    ) as Array<{ id?: string }>;
    if (matches.length === 1 && matches[0]?.id) {
      ownerRow = database.db
        .select()
        .from(reviewBrowserTurns)
        .where(eq(reviewBrowserTurns.id, matches[0].id))
        .get();
    } else if (matches.length > 1) {
      // Multiple eligible owners for the same digest -> ambiguous!
      return { ownerState: "unknown" };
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
 * Indexed unresolved-conflict projection over `review_browser_turns` and
 * `review_browser_turn_resolutions` (K-148-007).
 *
 * Replaces bounded recent-row scanning: a draft conflict (identified by
 * `observed_draft_sha256`) remains unresolved until an explicit recovery
 * receipt referencing that conflict's `observed_draft_sha256` (or the blocked
 * attempt) is recorded AFTER the conflict — unrelated successful deliveries
 * or unrelated history rows never obscure or clear an unresolved conflict.
 */
export function inspectProfileDraftConflict(
  database: DatabaseHandle,
  input: {
    profileId: string;
    threshold?: number;
  },
): ProfileDraftConflictProjection {
  const threshold = Math.max(2, input.threshold ?? 2);
  // Compute latest explicit resolution timestamp per observed_draft_sha256 on this profile.
  const resolutionRows = database.sqlite.prepare(`
    select coalesce(t.observed_draft_sha256, t.draft_sha256) as resolvedSha,
           max(r.created_at) as resolvedAt
      from review_browser_turn_resolutions r
      join review_browser_turns t on t.id = r.attempt_id
     where t.profile_id = ?
       and r.resolution in ('prepared_draft_recovered_requeue', 'prepared_draft_retained_requeue', 'confirmed_prompt_absent_requeue')
     group by coalesce(t.observed_draft_sha256, t.draft_sha256)
  `).all(input.profileId) as Array<{ resolvedSha: string | null; resolvedAt: string | null }>;
  const resolvedAtBySha = new Map<string, string>();
  for (const r of resolutionRows) {
    if (r.resolvedSha && r.resolvedAt) {
      resolvedAtBySha.set(r.resolvedSha, r.resolvedAt);
    }
  }

  // Unbounded query over blocked draft-conflict attempts for this profile (no 20-row cutoff!).
  const conflictRows = database.sqlite.prepare(`
    select id,
           created_at as createdAt,
           observed_draft_kind as observedDraftKind,
           observed_draft_sha256 as observedDraftSha256,
           observed_draft_attempt_id as observedDraftAttemptId,
           observed_draft_owner_state as observedDraftOwnerState
      from review_browser_turns
     where profile_id = ?
       and state = 'blocked_browser'
       and observed_draft_sha256 is not null
       and observed_draft_kind in ('other_kontrol_draft', 'foreign_draft')
     order by created_at desc
  `).all(input.profileId) as Array<{
    id: string;
    createdAt: string;
    observedDraftKind: string;
    observedDraftSha256: string;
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

  for (const row of conflictRows) {
    const resolvedAt = resolvedAtBySha.get(row.observedDraftSha256);
    if (resolvedAt && row.createdAt <= resolvedAt) {
      continue;
    }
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
