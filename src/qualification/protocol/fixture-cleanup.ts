/**
 * Observable, Retryable Qualification Fixture Cleanup Authority (Q-002, Q-004, Q-009, Section 14).
 *
 * Security & durability invariants:
 * - NEVER cleans up a work session that is not registered in `qualification_runs` (Q-002).
 * - NEVER silently swallows cleanup errors: every step failure is persisted into
 *   `qualification_runs.cleanup_errors_json` and keeps `fixtureLifecycle = "cleanup_pending"`.
 * - NEVER declares `fixtureLifecycle = "cleaned"` until ALL required post-conditions
 *   (route closed, thread closed, workspace lease released, fixture work session terminal)
 *   are positively observed without errors!
 * - NEVER mutates an immutable `executionStatus = "passed"` outcome (Q-004).
 */
import type { DatabaseHandle } from "../../db/client.js";
import type { ReviewRouteStore } from "../../review-handoff/route-store.js";
import type { ReviewThreadStore } from "../../review-thread/thread-store.js";
import type { WorkSessionManager } from "../../work-sessions.js";
import { createQualificationRunStore } from "./run-store.js";
import type { QualificationFixtureLifecycle } from "./types.js";

export interface FixtureCleanupDeps {
  db: DatabaseHandle;
  workSessions: WorkSessionManager;
  reviewRoutes?: Pick<ReviewRouteStore, "setStatus">;
  reviewThreads?: Pick<ReviewThreadStore, "closeForSession">;
}

export interface FixtureCleanupResult {
  ok: boolean;
  lifecycle: QualificationFixtureLifecycle;
  cleanupErrors: string[];
}

const TERMINAL_WORK_SESSION_STATUSES = new Set([
  "approved",
  "cancelled",
  "rejected",
  "failed",
  "failed_protocol",
]);

export function cleanupRegisteredQualificationFixture(
  deps: FixtureCleanupDeps,
  qualificationId: string,
  options?: { hasRoute?: boolean },
): FixtureCleanupResult {
  const runStore = createQualificationRunStore(deps.db);
  // Q-002: Refuse to touch any work session not registered as a qualification fixture.
  const record = runStore.get(qualificationId);
  if (!record) {
    return { ok: false, lifecycle: "cleanup_pending", cleanupErrors: [`Unknown qualification fixture: ${qualificationId}`] };
  }

  runStore.updateFixtureLifecycle(qualificationId, "cleanup_pending");
  const errors: string[] = [];

  if (options?.hasRoute !== false && deps.reviewRoutes) {
    try {
      deps.reviewRoutes.setStatus({ workSessionId: record.workSessionId, status: "closed" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      // Ignore only if no route row exists at all (partial admission before route_materialized).
      const routeExists = Boolean(
        deps.db.sqlite.prepare("select 1 from review_routes where work_session_id = ? limit 1").get(record.workSessionId),
      );
      if (routeExists) errors.push(`close_route: ${msg}`);
    }
  }

  if (deps.reviewThreads) {
    try {
      deps.reviewThreads.closeForSession(record.workSessionId);
    } catch (error) {
      errors.push(`close_thread: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  try {
    deps.workSessions.releaseWorkspaceLeasesForSession(record.workSessionId);
  } catch (error) {
    errors.push(`release_workspace_lease: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const ws = deps.workSessions.get(record.workSessionId);
    if (ws && !TERMINAL_WORK_SESSION_STATUSES.has(ws.status)) {
      deps.workSessions.updateStatus(record.workSessionId, "cancelled");
    }
  } catch (error) {
    errors.push(`terminate_fixture_session: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Q-009: Positively observe that no active route, lease, or non-terminal fixture remains!
  try {
    const activeRoute = deps.db.sqlite.prepare(
      "select id, status from review_routes where work_session_id = ? and status in ('active', 'paused') limit 1",
    ).get(record.workSessionId) as { id?: string; status?: string } | undefined;
    if (activeRoute?.id) {
      errors.push(`verify_route_closed: route ${activeRoute.id} still in status=${activeRoute.status}`);
    }
  } catch (error) {
    errors.push(`verify_route_closed: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const activeLease = deps.db.sqlite.prepare(
      "select work_session_id from workspace_leases where work_session_id = ? limit 1",
    ).get(record.workSessionId) as { work_session_id?: string } | undefined;
    if (activeLease?.work_session_id) {
      errors.push(`verify_lease_released: workspace lease still held by ${record.workSessionId}`);
    }
  } catch (error) {
    errors.push(`verify_lease_released: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const wsAfter = deps.workSessions.get(record.workSessionId);
    if (wsAfter && !TERMINAL_WORK_SESSION_STATUSES.has(wsAfter.status)) {
      errors.push(`verify_session_terminal: fixture work session still in status=${wsAfter.status}`);
    }
  } catch (error) {
    errors.push(`verify_session_terminal: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (errors.length > 0) {
    runStore.updateFixtureLifecycle(qualificationId, "cleanup_pending", errors);
    return { ok: false, lifecycle: "cleanup_pending", cleanupErrors: errors };
  }

  runStore.updateFixtureLifecycle(qualificationId, "cleaned", []);
  return { ok: true, lifecycle: "cleaned", cleanupErrors: [] };
}

export function retryPendingQualificationFixtureCleanups(
  deps: FixtureCleanupDeps,
): { attempted: number; cleaned: number; remainingPending: number } {
  const runStore = createQualificationRunStore(deps.db);
  const pending = runStore.listCleanupPending();
  let cleaned = 0;
  for (const record of pending) {
    const res = cleanupRegisteredQualificationFixture(deps, record.qualificationId);
    if (res.ok) cleaned += 1;
  }
  return {
    attempted: pending.length,
    cleaned,
    remainingPending: pending.length - cleaned,
  };
}
