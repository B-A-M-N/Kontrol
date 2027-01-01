/**
 * MaintenanceCoordinator: the periodic bounded maintenance loop (event
 * compaction, approval expiry, mutation-receipt reconciliation, filesystem
 * snapshot GC + stale session-pin pruning, DB checkpoint).
 *
 * Extracted verbatim from server.ts's createServer closure (P0 refactor). The
 * coordinator owns its timer and stats; createServer consumes
 * `maintenance.stats` for /diagnostics and calls `maintenance.stop()` on
 * shutdown.
 */
import { performance } from "node:perf_hooks";
import { logEvent } from "../logger.js";
import type { ServerConfig } from "../config.js";
import type { DatabaseHandle } from "../db/client.js";
import type { FilesystemSnapshotStore } from "../filesystem-snapshot-store.js";
import type { ReviewCheckpointManager } from "../review-checkpoints.js";
import { iterateDurableSnapshotRoots, type DurableSnapshotRoot } from "./snapshot-roots.js";
import { APPROVAL_SURFACE_RECENCY_MS } from "../approval-surface.js";

/** Surface-evidence retention: twice the recency window, so recent evidence
 * cannot be pruned before it expires from the projection. */
const APPROVAL_SURFACE_RETENTION_MS = APPROVAL_SURFACE_RECENCY_MS * 2;

/** Canonical terminal work-session statuses (shared with server.ts). */
export const terminalWorkSessionStatuses = new Set(["approved", "rejected", "cancelled", "failed", "failed_protocol"]);

/** Prevent duplicate active MaintenanceCoordinator instances on the same DatabaseHandle (K166-37, NC-40/NC-63). */
const activeCoordinatorByDb = new WeakMap<DatabaseHandle, { id: string }>();

export interface MaintenanceDeps {
  config: ServerConfig;
  db?: DatabaseHandle;
  workSessions: {
    reconcileRuntimeStates(cursor: string | undefined, pageSize: number): { hasMore: boolean; nextAfterId?: string };
    listSessionIdsNeedingCompaction(cursor: string | undefined, pageSize: number): string[];
    get(workSessionId: string): { id: string } | undefined;
  };
  approvalRequests: {
    expirePending(reason: undefined, pageSize: number): Array<{ approvalId: string; workSessionId?: string }>;
  };
  onApprovalExpired?: (approvalId: string) => void;
  /** K-004/K17-003: bounded presentation-recovery re-drive for failing surfaces. */
  presentationRecovery?: {
    listRecoveryDue(now: string, limit: number): Array<{ approvalId: string; state: string; recoveryAttempts?: number; updatedAt: string; presentationRevision: number }>;
    claimAndRecoverPresentation(input: { approvalId: string; expectedRevision: number; now: string; maximumAttempts: number }): { result: string };
    /** K17-004: notify the attention surface that a fresh attempt exists. */
    onRedrive?(approvalId: string): void;
  };
  /** A-003: authoritative approval expiry lookup for recovery bounding. */
  approvalExpiry?: (approvalId: string) => string | undefined;
  /** K-001: prune observed-surface evidence past its retention window. */
  pruneSurfaceEvents?: (olderThan: string) => number;
  eventStore: {
    appendEvent(event: { type: string; sessionId: string; payload: Record<string, unknown> }, opts?: { publish?: boolean }): unknown;
    compactSessionEvents(sessionId: string, opts: { retentionDays: number; maxRows: number }): number;
    pruneCommittedTelemetryIngress(cutoff: string, limit: number): number;
  };
  mutationReceipts: {
    reconcile(opts: { limit: number }): { pendingSample: unknown[]; pendingHasMore: boolean; deletedCompleted: number };
  };
  reviewCheckpoints: Pick<ReviewCheckpointManager, "getSnapshotStore">;
  managedWorktreeGc?: () => Promise<{ removed: number; retained: number; failed: number }>;
  /** Prune unreferenced, completed migration backups after retention. */
  pruneDeploymentBackups?: () => string[];
  /** K166-20: Recurring bounded admission reservation recovery & event replay. */
  admissionRecovery?: {
    runPass(): {
      resumed: number;
      compensated: number;
      reconciled: number;
      cleanupPending: number;
      inconsistent: number;
      eventDeliveryFailures: number;
      errors: string[];
    };
  };
}

export function createMaintenanceCoordinator(deps: MaintenanceDeps) {
  const { config, db, workSessions, approvalRequests, eventStore, mutationReceipts, reviewCheckpoints, managedWorktreeGc, pruneDeploymentBackups, onApprovalExpired, presentationRecovery, approvalExpiry, pruneSurfaceEvents, admissionRecovery } = deps;
  const coordinatorToken = { id: `maint_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` };
  if (db) {
    if (activeCoordinatorByDb.has(db)) {
      throw new Error("maintenance_coordinator_already_active: A MaintenanceCoordinator is already running for this DatabaseHandle; stop() it before starting another.");
    }
    activeCoordinatorByDb.set(db, coordinatorToken);
  }
  const reportMaintenanceFailure = (scope: string, error: unknown, fields: Record<string, unknown> = {}) => {
    const detail = error instanceof Error ? error.message : String(error);
    logEvent(config.logging, "error", "maintenance_failure", { scope, detail, ...fields });
    console.error(`[kontrol] maintenance failure (${scope}): ${detail}`);
  };

  // P1 #23: Periodic maintenance loop — event compaction, stale approval
  // reconciliation, and DB checkpoint. Runs every 5 minutes. Compaction is
  // deliberately chunked and yielded between sessions: a large historical
  // telemetry backlog must not monopolize the serving isolate.
  const MAINTENANCE_INTERVAL_MS = config.maintenanceIntervalMs;
  const MAINTENANCE_BUDGET_MS = config.maintenanceBudgetMs;
  const MAINTENANCE_PAGE_SIZE = 100;
  // A-003: bounded presentation-recovery policy. The initial deadline is
  // short (armed by the attention dispatcher); maintenance re-drives with
  // exponential backoff, never past the approval's own expiry, and never
  // beyond this attempt ceiling.
  const PRESENTATION_RECOVERY_MAX_ATTEMPTS = 5;
  const TELEMETRY_INGRESS_PRUNE_PAGE_SIZE = 500;
  const COMPACT_PAGE_SIZE = 500;
  const COMPACT_BATCH_SIZE = 250;
  let maintenanceStopped = false;
  let maintenanceRunning = false;
  let currentCycleCompletion: Promise<void> | undefined;
  let resolveCurrentCycle: (() => void) | undefined;
  let runtimeReconciliationCursor: string | undefined;
  let compactionCursor: string | undefined;
  const maintenanceStats: {
    running: boolean;
    backlog: boolean;
    cycles: number;
    lastStartedAt?: string;
    lastCompletedAt?: string;
    lastDurationMs: number;
    maxDurationMs: number;
    compactedRows: number;
    telemetryIngressReceiptsPruned: number;
    pendingMutationReceipts: number;
    lastError?: string;
    /** P0: set when durable snapshot-root enumeration failed. Snapshot GC is
     * skipped entirely while degraded — reclaiming with a partial root set
     * could delete DB-referenced submissions. */
    snapshotRootsDegraded?: boolean;
    snapshotRootsLastError?: string;
  } = {
    running: false,
    backlog: false,
    cycles: 0,
    lastDurationMs: 0,
    maxDurationMs: 0,
    compactedRows: 0,
    telemetryIngressReceiptsPruned: 0,
    pendingMutationReceipts: 0,
  };

  // P0 #2: Durable filesystem snapshot roots held in SQLite. A submitted
  // snapshot may no longer be a current baseline yet still be required for
  // approval or immutable mission verification — so GC must root from these
  // tables, not just from the manifest directory.
  //
  // P0 fail-closed: the shared collector (runtime/snapshot-roots.ts) THROWS
  // when the durable root set cannot be enumerated. A maintenance caller that
  // swallowed that error and passed an empty root set to GC would turn "I
  // could not determine what data is live" into "nothing in SQLite is live".
  // The GC slice is skipped while degraded; the next cycle retries.
  let snapshotRootEnumerationFailed = false;
  const collectFsSnapshotDbRoots = function* (): Generator<DurableSnapshotRoot> {
    try {
      yield* iterateDurableSnapshotRoots(db);
    } catch (error) {
      snapshotRootEnumerationFailed = true;
      throw error;
    }
  };

  const snapshotGcSlice = async (
    store: FilesystemSnapshotStore,
    budgetMs: number,
    pageSize: number,
  ): Promise<{ result?: unknown; hasMore?: boolean; error?: string }> => {
    try {
      const { result, hasMore } = await store.gcSlice({
        budgetMs,
        pageSize,
        listDbSnapshots: collectFsSnapshotDbRoots,
        dryRun: false,
      });
      return { result, hasMore };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  };

  // P1: Drop workspace-session baseline pins whose key is no longer a
  // nonterminal work session (terminal or gone). This is what lets GC actually
  // reclaim the blobs those stale pins were rooting.
  const pruneStaleSessionBaselines = async (): Promise<void> => {
    if (!db) return;
    const store = reviewCheckpoints.getSnapshotStore();
    try {
      const rows = db.sqlite.prepare(
        "select ws.id as work_session_id, ws.status as status, ws.workspace_session_id as wsid from work_sessions ws",
      ).all() as Array<{ work_session_id: string; status: string; wsid: string }>;
      const nonterminalByWorkspace = new Map<string, Set<string>>();
      for (const row of rows) {
        let set = nonterminalByWorkspace.get(row.wsid);
        if (!set) {
          set = new Set();
          nonterminalByWorkspace.set(row.wsid, set);
        }
        if (row.status && terminalWorkSessionStatuses.has(row.status)) continue;
        set.add(row.work_session_id);
      }
      for (const [workspaceId, nonterminal] of nonterminalByWorkspace) {
        await store.pruneSessionBaselines(workspaceId, nonterminal);
      }
    } catch (error) {
      reportMaintenanceFailure("snapshot_gc_prune_pins", error);
    }
  };

  const runMaintenanceCycle = (): void => {
    if (maintenanceStopped || maintenanceRunning) return;
    maintenanceRunning = true;
    maintenanceStats.running = true;
    maintenanceStats.cycles++;
    maintenanceStats.lastStartedAt = new Date().toISOString();
    maintenanceStats.lastError = undefined;
    currentCycleCompletion = new Promise<void>((resolve) => { resolveCurrentCycle = resolve; });
    const startedAt = performance.now();
    let page: string[] = [];
    let pageIndex = 0;
    let runtimeReconciliationDone = false;
    let approvalExpiryDone = false;
    let presentationRecoveryDone = !presentationRecovery;
    let admissionRecoveryDone = !admissionRecovery;
    let mutationReceiptReconciliationDone = false;
    let telemetryIngressPruningDone = false;
    let snapshotGcDone = false;
    let managedWorktreeGcDone = !managedWorktreeGc;

    const finish = (backlog: boolean): void => {
      const durationMs = Math.round(performance.now() - startedAt);
      maintenanceStats.running = false;
      maintenanceStats.backlog = backlog;
      maintenanceStats.lastDurationMs = durationMs;
      maintenanceStats.maxDurationMs = Math.max(maintenanceStats.maxDurationMs, durationMs);
      maintenanceStats.lastCompletedAt = new Date().toISOString();
      maintenanceRunning = false;
      const resolve = resolveCurrentCycle;
      currentCycleCompletion = undefined;
      resolveCurrentCycle = undefined;
      resolve?.();
    };

    const step = async (): Promise<void> => {
      if (maintenanceStopped) {
        finish(false);
        return;
      }
      // Every expensive operation is a bounded batch. Stop the cycle at the
      // wall-clock budget and leave the cursor for the next maintenance tick.
      if (performance.now() - startedAt >= MAINTENANCE_BUDGET_MS) {
        finish(true);
        return;
      }
      try {
        // Every maintenance class advances in bounded pages. A page is still
        // synchronous SQLite work, but it cannot turn a large historical
        // database into an unbounded serving-thread sweep.
        if (!runtimeReconciliationDone) {
          const runtimePage = workSessions.reconcileRuntimeStates(runtimeReconciliationCursor, MAINTENANCE_PAGE_SIZE);
          runtimeReconciliationCursor = runtimePage.hasMore ? runtimePage.nextAfterId : undefined;
          runtimeReconciliationDone = !runtimePage.hasMore;
          setImmediate(step);
          return;
        }

        if (!approvalExpiryDone) {
          const expiredApprovals = approvalRequests.expirePending(undefined, MAINTENANCE_PAGE_SIZE);
          for (const approval of expiredApprovals) {
            onApprovalExpired?.(approval.approvalId);
            const session = approval.workSessionId ? workSessions.get(approval.workSessionId) : undefined;
            if (!session) continue;
            try {
              eventStore.appendEvent({
                type: "recovery.approval.expired",
                sessionId: session.id,
                payload: { approvalId: approval.approvalId, reason: "approval timed out during maintenance" },
              }, { publish: false });
            } catch (error) {
              reportMaintenanceFailure("approval_expiry_event", error, { approvalId: approval.approvalId, sessionId: session.id });
            }
          }
          // An exactly full page may have another page behind it. Ask again on
          // the next yielded step; the second empty page closes the scan.
          approvalExpiryDone = expiredApprovals.length < MAINTENANCE_PAGE_SIZE;
          setImmediate(step);
          return;
        }

        // A-003/K17-003: presentation-recovery re-drive through ONE canonical
        // atomic admission (claimAndRecoverPresentation). Each due record is
        // claimed by revision CAS and either redriven, exhausted into an
        // explicit fallback state, or skipped as already-claimed — so a full
        // page of exhausted records can never strand the cursor: exhaustion
        // CHANGES eligible state, the deadline claim advances, or the scan
        // terminates. Recovery is bounded by attempts and clamped to the
        // approval's own expiry.
        if (!presentationRecoveryDone) {
          try {
            const nowIso = new Date().toISOString();
            const due = presentationRecovery!.listRecoveryDue(nowIso, MAINTENANCE_PAGE_SIZE);
            let stateChanged = false;
            for (const presentation of due) {
              const outcome = presentationRecovery!.claimAndRecoverPresentation({
                approvalId: presentation.approvalId,
                // K18-023: the CAS predicate is the caller-observed monotonic
                // integer revision (not a timestamp), so a stale observation
                // can never drive a newer record.
                expectedRevision: presentation.presentationRevision,
                now: nowIso,
                maximumAttempts: PRESENTATION_RECOVERY_MAX_ATTEMPTS,
              });
              if (outcome.result === "redriven") {
                stateChanged = true;
                presentationRecovery!.onRedrive?.(presentation.approvalId);
              } else if (outcome.result === "recovery_exhausted") {
                // Exhausted records leave the eligible set: the next page can
                // no longer return the same rows.
                stateChanged = true;
              }
            }
            presentationRecoveryDone = (due.length < MAINTENANCE_PAGE_SIZE) && !stateChanged;
          } catch (error) {
            reportMaintenanceFailure("approval_presentation_recovery", error);
            presentationRecoveryDone = true;
          }
          if (!presentationRecoveryDone) {
            setImmediate(step);
            return;
          }
        }

        // K166-20: Recurring bounded admission recovery reuses this single
        // lifecycle-managed maintenance loop (no overlapping runs, clean stop).
        if (!admissionRecoveryDone) {
          admissionRecoveryDone = true;
          try {
            const rec = admissionRecovery!.runPass();
            if (rec.errors.length > 0 || rec.inconsistent > 0 || rec.eventDeliveryFailures > 0) {
              const detail = `admission recovery incomplete (inconsistent=${rec.inconsistent}, cleanupPending=${rec.cleanupPending}, replayFailures=${rec.eventDeliveryFailures}): ${rec.errors.slice(0, 3).join("; ")}`;
              maintenanceStats.lastError = detail;
              reportMaintenanceFailure("admission_recovery", detail);
            }
          } catch (error) {
            maintenanceStats.lastError = error instanceof Error ? error.message : String(error);
            reportMaintenanceFailure("admission_recovery", error);
          }
          setImmediate(step);
          return;
        }

        // K-001: prune observed-surface evidence beyond its recency window.
        if (pruneSurfaceEvents) {
          try {
            pruneSurfaceEvents(new Date(Date.now() - APPROVAL_SURFACE_RETENTION_MS).toISOString());
          } catch (error) {
            reportMaintenanceFailure("approval_surface_event_prune", error);
          }
        }

        if (!mutationReceiptReconciliationDone) {
          const receiptMaintenance = mutationReceipts.reconcile({ limit: MAINTENANCE_PAGE_SIZE });
          maintenanceStats.pendingMutationReceipts = receiptMaintenance.pendingSample.length
            + (receiptMaintenance.pendingHasMore ? MAINTENANCE_PAGE_SIZE : 0);
          // Pending rows are an inspection result, not a deletion cursor:
          // they remain until an operator reconciles the authoritative
          // mutation outcome. Only completed-row pruning determines whether
          // another bounded page is needed.
          mutationReceiptReconciliationDone = receiptMaintenance.deletedCompleted < MAINTENANCE_PAGE_SIZE;
          if (!mutationReceiptReconciliationDone) {
            setImmediate(step);
            return;
          }
        }

        if (!telemetryIngressPruningDone) {
          try {
            const cutoff = new Date(Date.now() - config.telemetryIngressRetentionMs).toISOString();
            const pruned = eventStore.pruneCommittedTelemetryIngress(cutoff, TELEMETRY_INGRESS_PRUNE_PAGE_SIZE);
            maintenanceStats.telemetryIngressReceiptsPruned += pruned;
            telemetryIngressPruningDone = pruned < TELEMETRY_INGRESS_PRUNE_PAGE_SIZE;
          } catch (error) {
            maintenanceStats.lastError = error instanceof Error ? error.message : String(error);
            reportMaintenanceFailure("telemetry_ingress_retention", error);
            telemetryIngressPruningDone = true;
          }
          if (!telemetryIngressPruningDone) {
            setImmediate(step);
            return;
          }
        }

        if (!snapshotGcDone) {
          // P0 #2: Filesystem snapshot reachability GC, bounded by the same
          // wall-clock budget as the other maintenance classes. One gcSlice is
          // advanced per yielded step; if it reports more work, the next cycle
          // resumes (never monopolizing the serving thread).
          const store = reviewCheckpoints.getSnapshotStore();
          // gcSlice establishes durable roots before every destructive phase
          // and fails closed. Observe that result directly instead of doing a
          // redundant full SQLite root scan before each slice.
          snapshotRootEnumerationFailed = false;
          const slice = await snapshotGcSlice(store, MAINTENANCE_BUDGET_MS, MAINTENANCE_PAGE_SIZE);
          if (snapshotRootEnumerationFailed) {
            const detail = slice.error ?? "durable snapshot root enumeration failed";
            maintenanceStats.snapshotRootsDegraded = true;
            maintenanceStats.snapshotRootsLastError = detail;
            maintenanceStats.lastError = detail;
            reportMaintenanceFailure("snapshot_gc_db_roots", detail);
            snapshotGcDone = true;
            setImmediate(step);
            return;
          }
          if (slice.error) {
            maintenanceStats.lastError = slice.error;
            reportMaintenanceFailure("snapshot_gc", slice.error);
          } else {
            maintenanceStats.snapshotRootsDegraded = false;
            maintenanceStats.snapshotRootsLastError = undefined;
          }
          const wasDone = snapshotGcDone;
          snapshotGcDone = !slice.hasMore;
          // Once a full GC pass completes, drop stale session baseline pins so
          // the blobs they rooted become reclaimable.
          if (!wasDone && snapshotGcDone) await pruneStaleSessionBaselines();
          if (pruneDeploymentBackups) {
            try {
              pruneDeploymentBackups();
            } catch (error) {
              reportMaintenanceFailure("deployment_backup_prune", error);
            }
          }
          setImmediate(step);
          return;
        }

        if (!managedWorktreeGcDone) {
          // The registry examines at most one expired retired worktree per
          // cycle. Dirty/divergent worktrees stay registered and visible.
          managedWorktreeGcDone = true;
          try {
            const result = await managedWorktreeGc!();
            if (result.failed > 0) {
              const detail = `${result.failed} managed worktree cleanup operation(s) failed`;
              maintenanceStats.lastError = detail;
              reportMaintenanceFailure("managed_worktree_gc", detail, result);
            }
          } catch (error) {
            maintenanceStats.lastError = error instanceof Error ? error.message : String(error);
            reportMaintenanceFailure("managed_worktree_gc", error);
          }
          setImmediate(step);
          return;
        }

        if (pageIndex >= page.length) {
          page = workSessions.listSessionIdsNeedingCompaction(compactionCursor, COMPACT_PAGE_SIZE);
          pageIndex = 0;
          if (page.length === 0) {
            // A complete pass starts over on the next cycle; an interrupted
            // pass retains its cursor across cycles so it cannot repeatedly
            // rescan the same prefix after a budget expiry.
            compactionCursor = undefined;
            finish(false);
            return;
          }
        }

        const sessionId = page[pageIndex];
        const removed = eventStore.compactSessionEvents(sessionId, {
          retentionDays: 7,
          maxRows: COMPACT_BATCH_SIZE,
        });
        maintenanceStats.compactedRows += removed;
        // Keep the cursor on this session while a bounded batch indicates
        // more historical telemetry remains. This avoids skipping rows while
        // still yielding to the HTTP server after every transaction.
        if (removed < COMPACT_BATCH_SIZE) {
          compactionCursor = sessionId;
          pageIndex++;
        }
      } catch (error) {
        maintenanceStats.lastError = error instanceof Error ? error.message : String(error);
        reportMaintenanceFailure("maintenance_cycle", error);
        pageIndex++;
      }
      setImmediate(step);
    };
    step();
  };
  const maintenanceTimer = setInterval(runMaintenanceCycle, MAINTENANCE_INTERVAL_MS);
  maintenanceTimer.unref?.();

  /** Stop new cycles and drain the active bounded step before dependent stores close. */
  async function stop(): Promise<void> {
    maintenanceStopped = true;
    clearInterval(maintenanceTimer);
    try {
      await currentCycleCompletion;
    } finally {
      if (db && activeCoordinatorByDb.get(db) === coordinatorToken) {
        activeCoordinatorByDb.delete(db);
      }
    }
  }

  /** Seed the runtime-reconciliation cursor from startup recovery, so the
   * next maintenance cycle resumes where the startup pass left off instead of
   * rescanning the same prefix. */
  function resumeRuntimeReconciliationFrom(cursor: string | undefined): void {
    runtimeReconciliationCursor = cursor;
  }

  return { stats: maintenanceStats, stop, collectFsSnapshotDbRoots, resumeRuntimeReconciliationFrom };
}
