/**
 * Historical unrouted work-session recovery classification (Audit Section 9C).
 *
 * Distinct from pinned-conversation activation recovery (`classifyActivationCheckpoint`),
 * this module classifies historical work sessions that lack an active review route
 * into one of five safe, actionable operator dispositions:
 *
 *   - `attach_authorized_route`        : valid immutable pending submission ready for route attachment
 *   - `recover_execution_ownership`    : interrupted but recoverable single-owner execution
 *   - `checkpoint_evidence_unavailable`: missing checkpoint or incomplete immutable submission evidence
 *   - `abandon_or_archive`             : stale unowned non-terminal session safe to abandon/archive
 *   - `preserve_fence_requires_resolution`: ambiguous execution ownership / active lease fence
 */
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  acpRuns,
  reviewRoutes,
  workSessions,
  workSessionSubmissions,
  workspaceLeases,
} from "../db/schema.js";
import { TERMINAL_STATUSES } from "../review-workflow.js";

export type HistoricalWorkSessionDisposition =
  | "not_applicable"
  | "attach_authorized_route"
  | "recover_execution_ownership"
  | "checkpoint_evidence_unavailable"
  | "abandon_or_archive"
  | "preserve_fence_requires_resolution";

export interface HistoricalWorkSessionRecoveryReport {
  workSessionId: string;
  sessionStatus: string;
  hasActiveReviewRoute: boolean;
  disposition: HistoricalWorkSessionDisposition;
  recommendedAction: string;
  fencePreserved: boolean;
  details: {
    latestSubmissionId?: string;
    latestSubmissionStatus?: string;
    hasValidImmutableSnapshot: boolean;
    activeRunCount: number;
    latestRunId?: string;
    latestRunStatus?: string;
    activeLeaseOwnerWorkSessionId?: string;
  };
}

const ACTIVE_RUN_STATUSES = new Set(["created", "running", "resuming", "dispatch_uncertain", "cancelling"]);

export function classifyHistoricalWorkSessionRecovery(
  database: DatabaseHandle,
  workSessionId: string,
): HistoricalWorkSessionRecoveryReport | undefined {
  const session = database.db.select().from(workSessions).where(eq(workSessions.id, workSessionId)).get();
  if (!session) return undefined;

  const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.workSessionId, workSessionId)).get();
  const hasActiveReviewRoute = Boolean(route && (route.status === "active" || route.status === "paused"));

  const submissions = database.db.select().from(workSessionSubmissions)
    .where(eq(workSessionSubmissions.workSessionId, workSessionId))
    .all()
    .sort((a, b) => (b.submissionNumber ?? 0) - (a.submissionNumber ?? 0));
  const latestSubmission = submissions[0];

  const runs = database.db.select().from(acpRuns)
    .where(eq(acpRuns.workSessionId, workSessionId))
    .all()
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const activeRuns = runs.filter((r) => ACTIVE_RUN_STATUSES.has(r.status));
  const latestRun = runs[0];

  const lease = database.db.select().from(workspaceLeases)
    .where(eq(workspaceLeases.workspaceSessionId, session.workspaceSessionId))
    .get();

  const hasValidImmutableSnapshot = Boolean(
    latestSubmission
    && (latestSubmission.snapshotKind === "git" || latestSubmission.snapshotKind === "filesystem")
    && typeof latestSubmission.snapshotRef === "string"
    && latestSubmission.snapshotRef.trim().length > 0
    && typeof latestSubmission.diffSha256 === "string"
    && latestSubmission.diffSha256.trim().length > 0,
  );

  const details = {
    ...(latestSubmission ? { latestSubmissionId: latestSubmission.id, latestSubmissionStatus: latestSubmission.status } : {}),
    hasValidImmutableSnapshot,
    activeRunCount: activeRuns.length,
    ...(latestRun ? { latestRunId: latestRun.runId, latestRunStatus: latestRun.status } : {}),
    ...(lease ? { activeLeaseOwnerWorkSessionId: lease.workSessionId } : {}),
  };

  if (TERMINAL_STATUSES.has(session.status) || hasActiveReviewRoute) {
    return {
      workSessionId,
      sessionStatus: session.status,
      hasActiveReviewRoute,
      disposition: "not_applicable",
      recommendedAction: TERMINAL_STATUSES.has(session.status)
        ? "Work session is already terminal."
        : "Work session already has an attached review route; use review-route controls.",
      fencePreserved: false,
      details,
    };
  }

  // 1. Ambiguous execution ownership / cancelling / uncertain dispatch -> preserve fence!
  const leaseConflict = Boolean(lease && lease.workSessionId !== workSessionId);
  const ambiguousRunState =
    activeRuns.length > 1
    || session.status === "cancelling"
    || activeRuns.some((r) => r.status === "dispatch_uncertain" || r.status === "cancelling");
  if (ambiguousRunState || leaseConflict) {
    return {
      workSessionId,
      sessionStatus: session.status,
      hasActiveReviewRoute: false,
      disposition: "preserve_fence_requires_resolution",
      recommendedAction: "Preserve workspace lease fence and resolve ambiguous or uncertain execution ownership before modifying or attaching a route.",
      fencePreserved: true,
      details,
    };
  }

  // 2. Pending review submission: distinguish valid immutable snapshot vs missing checkpoint evidence.
  if (session.status === "awaiting_review" || latestSubmission?.status === "pending") {
    if (hasValidImmutableSnapshot) {
      return {
        workSessionId,
        sessionStatus: session.status,
        hasActiveReviewRoute: false,
        disposition: "attach_authorized_route",
        recommendedAction: "Attach an authorized reviewer route via configure_review_loop to review this valid immutable pending submission.",
        fencePreserved: false,
        details,
      };
    }
    return {
      workSessionId,
      sessionStatus: session.status,
      hasActiveReviewRoute: false,
      disposition: "checkpoint_evidence_unavailable",
      recommendedAction: "Original immutable checkpoint evidence is unavailable; refuse automatic route attachment and explicitly archive or rerun in a clean workspace.",
      fencePreserved: true,
      details,
    };
  }

  // 3. Interrupted but recoverable single-owner execution.
  if (activeRuns.length === 1 && (session.status === "in_progress" || session.status === "changes_requested")) {
    return {
      workSessionId,
      sessionStatus: session.status,
      hasActiveReviewRoute: false,
      disposition: "recover_execution_ownership",
      recommendedAction: "Inspect adapter execution ownership or reconcile/cancel the interrupted worker attempt before resuming.",
      fencePreserved: true,
      details,
    };
  }

  // 4. Stale unowned non-terminal session (no active run, no pending submission).
  return {
    workSessionId,
    sessionStatus: session.status,
    hasActiveReviewRoute: false,
    disposition: "abandon_or_archive",
    recommendedAction: "Session has no live worker ownership or pending submission; explicitly abandon/archive via resolve_historical_work_session.",
    fencePreserved: false,
    details,
  };
}

export interface ReconcileDeadHistoricalExecutionResult {
  ok: boolean;
  reason?: string;
  reconciledRunIds: string[];
  previousDisposition?: HistoricalWorkSessionDisposition;
}

/**
 * K-REV-065: Operator-confirmed reconciliation for historical `running`,
 * `cancelling`, or `dispatch_uncertain` ACP runs whose exact agent identity is
 * deregistered/unbound and whose worker lease is expired.
 *
 * Fail-closed invariants:
 * - Requires explicit `confirmNoLiveExecution: true` and audit `reason`.
 * - Refuses if ANY non-terminal run belongs to a currently alive registered agent.
 * - Refuses if ANY non-terminal run holds an unexpired `workerLeaseUntil`.
 * - Never replays or dispatches uncertain work; transitions correlated non-terminal
 *   `acp_runs` rows to `"cancelled"` with an audit trail while preserving all
 *   historical records.
 */
export function reconcileDeadHistoricalExecution(input: {
  database: DatabaseHandle;
  workSessionId: string;
  aliveAgentIds: ReadonlySet<string>;
  confirmNoLiveExecution: boolean;
  reason: string;
  now?: Date;
}): ReconcileDeadHistoricalExecutionResult {
  const report = classifyHistoricalWorkSessionRecovery(input.database, input.workSessionId);
  if (!report) {
    return { ok: false, reason: `Work session ${input.workSessionId} not found.`, reconciledRunIds: [] };
  }
  if (report.disposition !== "recover_execution_ownership" && report.disposition !== "preserve_fence_requires_resolution") {
    return {
      ok: false,
      reason: `Work session ${input.workSessionId} has disposition "${report.disposition}"; reconcile_dead_execution applies only to recover_execution_ownership or preserve_fence_requires_resolution.`,
      reconciledRunIds: [],
      previousDisposition: report.disposition,
    };
  }
  if (!input.confirmNoLiveExecution) {
    return {
      ok: false,
      reason: "Operator must explicitly set confirmNoLiveExecution=true after verifying no live process remains.",
      reconciledRunIds: [],
      previousDisposition: report.disposition,
    };
  }
  const reason = input.reason.trim();
  if (reason.length < 4) {
    return {
      ok: false,
      reason: "A non-empty operator audit reason (at least 4 characters) is required.",
      reconciledRunIds: [],
      previousDisposition: report.disposition,
    };
  }

  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  const runs = input.database.db.select().from(acpRuns)
    .where(eq(acpRuns.workSessionId, input.workSessionId))
    .all();
  const activeRuns = runs.filter((r) => ACTIVE_RUN_STATUSES.has(r.status));

  for (const run of activeRuns) {
    if (run.agentId && input.aliveAgentIds.has(run.agentId)) {
      return {
        ok: false,
        reason: `Refused: run ${run.runId} belongs to live registered agent ${run.agentId}; cancel through the live adapter instead.`,
        reconciledRunIds: [],
        previousDisposition: report.disposition,
      };
    }
    if (run.workerLeaseUntil) {
      const leaseMs = Date.parse(run.workerLeaseUntil);
      if (Number.isFinite(leaseMs) && leaseMs > nowMs) {
        return {
          ok: false,
          reason: `Refused: run ${run.runId} still has an active worker lease until ${run.workerLeaseUntil}.`,
          reconciledRunIds: [],
          previousDisposition: report.disposition,
        };
      }
    }
  }

  const auditMessage = `operator_reconciled_dead_execution: ${reason}`;
  const reconciledRunIds: string[] = [];
  for (const run of activeRuns) {
    input.database.db.update(acpRuns)
      .set({
        status: "cancelled",
        errorMessage: auditMessage,
        finishedAt: nowIso,
      })
      .where(eq(acpRuns.runId, run.runId))
      .run();
    reconciledRunIds.push(run.runId);
  }

  return {
    ok: true,
    reconciledRunIds,
    previousDisposition: report.disposition,
  };
}
