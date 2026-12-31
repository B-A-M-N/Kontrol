/**
 * Canonical authoritative terminal-session review cleanup.
 *
 * Enforces the invariant inside the caller's SQLite transaction:
 *   Terminal work session
 *     => no active/paused review route
 *     => no active/paused/pending reviewer thread
 *     => no executable outstanding browser turn
 *     => no open review handoff or queued thread message
 *     => no unrevoked activation grant, review-thread reviewer context,
 *        or work-session policy grant
 *
 * Shared by:
 *   - `WorkSessionStore.updateStatus` (`src/work-sessions/session-store.ts`)
 *   - `ReviewRouteStore.closeThreadForSession` (`src/review-handoff/route-store.ts`)
 *   - `reconcileTerminalWorkSessionRoutesPage` (`src/server/startup-recovery.ts`)
 */
import type { DatabaseHandle } from "../db/client.js";
import { resolveAppliedSchemaState } from "../db/schema-state.js";

export interface TerminalReviewCleanupSummary {
  closedRoutes: number;
  closedThreads: number;
  revokedActivations: number;
  revokedReviewerContexts: number;
  closedHandoffs: number;
  supersededMessages: number;
  supersededTurns: number;
  revokedSessionGrants: number;
}

function resolveTerminalCleanupSchemaStrictness(database: DatabaseHandle): boolean {
  const state = resolveAppliedSchemaState(database, 141);
  if (state.kind === "unknown") {
    throw new Error(
      `terminal_cleanup_schema_unknown: Cannot determine schema version during terminal review cleanup (${state.reason}).`,
    );
  }
  return state.kind === "known_current";
}

function runCleanupStatement(
  strictSchema: boolean,
  tableLabel: string,
  fn: () => { changes?: number | bigint },
): number {
  try {
    return Number(fn().changes ?? 0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!strictSchema && /no such table/i.test(message)) return 0;
    if (strictSchema && /no such table/i.test(message)) {
      throw new Error(
        `terminal_cleanup_schema_error: Required review-authority table "${tableLabel}" is missing on a full-schema database (${message}).`,
      );
    }
    throw error;
  }
}

export function closeReviewAuthorityForTerminalSession(
  database: DatabaseHandle,
  workSessionId: string,
  now = new Date().toISOString(),
): TerminalReviewCleanupSummary {
  const strictSchema = resolveTerminalCleanupSchemaStrictness(database);

  const closedRoutes = runCleanupStatement(strictSchema, "review_routes", () =>
    database.sqlite.prepare(`
      update review_routes
         set status = 'closed',
             route_epoch = route_epoch + 1,
             revision = revision + 1,
             updated_at = ?
       where work_session_id = ?
         and status != 'closed'
    `).run(now, workSessionId),
  );

  const closedThreads = runCleanupStatement(strictSchema, "review_threads", () =>
    database.sqlite.prepare(`
      update review_threads
         set status = 'closed',
             closed_at = coalesce(closed_at, ?),
             revision = revision + 1
       where work_session_id = ?
         and status != 'closed'
    `).run(now, workSessionId),
  );

  const revokedActivations = runCleanupStatement(strictSchema, "review_thread_activations", () =>
    database.sqlite.prepare(`
      update review_thread_activations
         set revoked_at = coalesce(revoked_at, ?)
       where revoked_at is null
         and consumed_at is null
         and (
           route_id in (select id from review_routes where work_session_id = ?)
           or thread_id in (select id from review_threads where work_session_id = ?)
         )
    `).run(now, workSessionId, workSessionId),
  );

  const revokedReviewerContexts = runCleanupStatement(strictSchema, "reviewer_contexts", () =>
    database.sqlite.prepare(`
      update reviewer_contexts
         set revoked_at = coalesce(revoked_at, ?)
       where scope_kind = 'review_thread'
         and revoked_at is null
         and scope_ref in (select id from review_threads where work_session_id = ?)
    `).run(now, workSessionId),
  );

  const closedHandoffs = runCleanupStatement(strictSchema, "review_handoffs", () =>
    database.sqlite.prepare(`
      update review_handoffs
         set status = 'closed',
             claimed_by_principal_id = null,
             claimed_by_owner_context_id = null,
             claimed_at = null,
             claim_expires_at = null,
             completed_at = coalesce(completed_at, ?),
             revision = revision + 1
       where work_session_id = ?
         and status not in ('closed', 'feedback_committed')
    `).run(now, workSessionId),
  );

  const supersededMessages = runCleanupStatement(strictSchema, "review_thread_messages", () =>
    database.sqlite.prepare(`
      update review_thread_messages
         set status = 'superseded',
             revision = revision + 1,
             updated_at = ?
       where work_session_id = ?
         and status in ('awaiting_activation', 'queued', 'presenting', 'presented', 'reviewer_claimed')
    `).run(now, workSessionId),
  );

  const supersededTurns = runCleanupStatement(strictSchema, "review_browser_turns", () =>
    database.sqlite.prepare(`
      update review_browser_turns
         set state = 'superseded',
             lease_token_sha256 = null,
             lease_expires_at = null
       where review_thread_id in (select id from review_threads where work_session_id = ?)
         and state in ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain')
    `).run(workSessionId),
  );

  const revokedSessionGrants = runCleanupStatement(strictSchema, "policy_approval_grants", () =>
    database.sqlite.prepare(`
      update policy_approval_grants
         set revoked_at = coalesce(revoked_at, ?)
       where scope = 'work_session'
         and scope_id = ?
         and revoked_at is null
    `).run(now, workSessionId),
  );

  // K-WAKE-005 / K-WAKE-017: Cancel any active external reviewer invocations when the work session terminates.
  runCleanupStatement(false, "reviewer_invocations", () =>
    database.sqlite.prepare(`
      update reviewer_invocations
         set state = 'cancelled',
             claim_fencing_token = null,
             claim_lease_expires_at = null,
             revision = revision + 1,
             updated_at = ?
       where work_session_id = ?
         and state not in ('settled', 'superseded', 'cancelled', 'expired')
    `).run(now, workSessionId),
  );

  return {
    closedRoutes,
    closedThreads,
    revokedActivations,
    revokedReviewerContexts,
    closedHandoffs,
    supersededMessages,
    supersededTurns,
    revokedSessionGrants,
  };
}
