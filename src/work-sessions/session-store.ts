import { normalizeWorkSessionPolicy } from "./types.js";
/**
 * WorkSessionStore: CRUD over the work_sessions table
 *
 * Extracted verbatim from SqliteWorkSessionManager (P1 god-object
 * decomposition). Shares the caller's DatabaseHandle. Cross-store effects
 * (workspace-lease release and onTerminal notification on terminal status)
 * are injected so this store never reaches into another store's module.
 */
import { randomUUID } from "node:crypto";
import { eq, desc } from "drizzle-orm";
import { closeReviewAuthorityForTerminalSession } from "../review-routing/terminal-cleanup.js";
import type { DatabaseHandle } from "../db/client.js";
import {
  workSessions,
  acpRuns,
  workspaceSessions,
  type WorkSessionRow,
} from "../db/schema.js";
import type {
  AuditAreaRecord,
  AuditAreaStatus,
  CompletionPolicy,
  WorkSession,
  WorkSessionStatus,
  WorkSessionTaskContract,
  WorkSessionTaskKind,
} from "./types.js";
import { isTerminalStatus, lifecycleForRuntimeState } from "./internal.js";
import { runtimeStateFor } from "./runtime-state.js";
import { getLatestSubmission, getLatestFeedback } from "./review-store.js";

function parseTaskContract(raw: string | null | undefined): WorkSessionTaskContract | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as WorkSessionTaskContract;
    return parsed && typeof parsed === "object" && typeof parsed.taskKind === "string"
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function parseAuditCoverage(raw: string | null | undefined): AuditAreaRecord[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as AuditAreaRecord[]) : undefined;
  } catch {
    return undefined;
  }
}

export interface WorkSessionStoreDeps {
  db: DatabaseHandle;
  /** Release this session's workspace leases (lease-store callback). */
  releaseWorkspaceLeasesForSession(workSessionId: string): number;
  /** Fence leases until owned child processes are confirmed stopped. */
  markWorkspaceLeaseCleanupPending(workSessionId: string): number;
  /** Optional terminal-status observer (grant revocation in server.ts). */
  onTerminal?: (workSessionId: string) => void | Promise<void>;
  onTerminalFailure?: (workSessionId: string, error: unknown) => void;
  /** Server-issued installation identity (state-owner stateId), bound at
   * session creation. Restored rows from another installation keep their
   * original value; claim paths refuse cross-installation access. */
  installationId?: string;
}

export function createWorkSessionStore(deps: WorkSessionStoreDeps) {
  const { db, releaseWorkspaceLeasesForSession, markWorkspaceLeaseCleanupPending, onTerminal, onTerminalFailure } = deps;

  const projectIdForWorkspace = (workspaceSessionId: string): string | undefined => {
    const row = db.db.select({ projectId: workspaceSessions.projectId })
      .from(workspaceSessions)
      .where(eq(workspaceSessions.id, workspaceSessionId))
      .get();
    return row?.projectId ?? undefined;
  };

  const latestRunForSession = (workSessionId: string): {
    status: string;
    lastHeartbeatAt?: string | null;
    workerLeaseUntil?: string | null;
    finishedAt?: string | null;
  } | undefined => {
    const row = db.db.select({
      status: acpRuns.status,
      lastHeartbeatAt: acpRuns.lastHeartbeatAt,
      workerLeaseUntil: acpRuns.workerLeaseUntil,
      finishedAt: acpRuns.finishedAt,
    }).from(acpRuns)
      .where(eq(acpRuns.workSessionId, workSessionId))
      .orderBy(desc(acpRuns.createdAt))
      .limit(1)
      .get();
    return row;
  };

  const enrichSession = (row: WorkSessionRow): WorkSession => {
    const latestSubmission = getLatestSubmission(db, row.id);
    const latestFeedback = getLatestFeedback(db, row.id);
    const status = row.status as WorkSessionStatus;
    const runtimeState = row.runtimeState && row.runtimeState !== "pending"
      ? row.runtimeState as import("./types.js").WorkSessionRuntimeState
      : runtimeStateFor(status, row.updatedAt, latestRunForSession(row.id));

    return {
      id: row.id,
      projectId: row.projectId ?? undefined,
      workspaceSessionId: row.workspaceSessionId,
      status,
      completionPolicy: (row.completionPolicy as CompletionPolicy | undefined) ?? "agent_completion",
      workflowMode: (row.workflowMode ?? "direct") as WorkSession["workflowMode"],
      reviewEpoch: row.reviewEpoch ?? 0,
      submittedBy: row.submittedBy,
      ownerContextId: row.ownerContextId ?? undefined,
      principalId: row.principalId ?? undefined,
      installationId: row.installationId ?? undefined,
      title: row.title ?? undefined,
      taskKind: (row.taskKind as WorkSessionTaskKind | null | undefined) ?? undefined,
      taskContract: parseTaskContract(row.taskContractJson),
      auditCoverage: parseAuditCoverage(row.auditCoverageJson),
      lastConsumedFeedbackId: row.lastConsumedFeedbackId ?? undefined,
      lastConsumedReviewEpoch: row.lastConsumedReviewEpoch ?? 0,
      requiredReviewTarget: (row.requiredReviewTarget as WorkSession["requiredReviewTarget"] | null | undefined) ?? undefined,
      requiredRouteId: row.requiredRouteId ?? undefined,
      requiredRouteTransport: row.requiredRouteTransport ?? undefined,
      requiredRouteProvider: row.requiredRouteProvider ?? undefined,
      requiredRouteOwnerPrincipalId: row.requiredRouteOwnerPrincipalId ?? undefined,
      requiredRoutePresetId: row.requiredRoutePresetId ?? undefined,
      requiredRoutePresetRevision: row.requiredRoutePresetRevision ?? undefined,
      authorOriginId: row.authorOriginId ?? undefined,
      activeOriginId: row.activeOriginId ?? undefined,
      activeOriginGeneration: row.activeOriginGeneration ?? undefined,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      latestSubmission,
      latestFeedback,
      lifecycle: lifecycleForRuntimeState(status, runtimeState),
      runtimeState,
    };
  };

  return {
    /** Hydrate a raw row into the enriched WorkSession projection. */
    enrichSession,

    create(input: {
      workspaceSessionId: string;
      submittedBy: string;
      title?: string;
      initialStatus?: "in_progress" | "drafting";
      completionPolicy?: CompletionPolicy;
      workflowMode?: "direct" | "kontrol_enforced";
      ownerContextId?: string;
      principalId?: string;
      taskKind?: WorkSessionTaskKind;
      taskContract?: WorkSessionTaskContract;
      requiredReviewTarget?: "webui" | "native_reviewer";
      requiredRouteId?: string;
      requiredRouteTransport?: string;
      requiredRouteProvider?: string;
      requiredRouteOwnerPrincipalId?: string;
      requiredRoutePresetId?: string;
      requiredRoutePresetRevision?: number;
      authorOriginId?: string;
      activeOriginId?: string;
      activeOriginGeneration?: number;
    }): WorkSession {
      const now = new Date().toISOString();
      const createInner = (): WorkSession => {
        const workspace = db.sqlite.prepare("select status from workspace_sessions where id = ?")
          .get(input.workspaceSessionId) as { status: string } | undefined;
        if (!workspace || workspace.status !== "active") {
          throw new Error(`Workspace ${input.workspaceSessionId} is not active and cannot accept a new work session.`);
        }
        const projectId = projectIdForWorkspace(input.workspaceSessionId);
        const taskKind = input.taskKind ?? input.taskContract?.taskKind;
        const taskContract = input.taskContract ?? (taskKind ? { taskKind } : undefined);
        const initialAuditCoverage: AuditAreaRecord[] | undefined =
          taskContract?.requiredComponents?.length
            ? taskContract.requiredComponents.map((area) => ({
                area,
                status: "uninspected" as const,
                evidenceReferences: [],
                updatedAt: now,
              }))
            : undefined;
        const session: WorkSession = {
          id: `wsess_${randomUUID()}`,
          projectId,
          workspaceSessionId: input.workspaceSessionId,
          status: input.initialStatus ?? "in_progress",
          ...normalizeWorkSessionPolicy(input),
          reviewEpoch: 0,
          submittedBy: input.submittedBy,
          ownerContextId: input.ownerContextId,
          principalId: input.principalId,
          title: input.title,
          taskKind,
          taskContract,
          auditCoverage: initialAuditCoverage,
          lastConsumedFeedbackId: undefined,
          lastConsumedReviewEpoch: 0,
          requiredReviewTarget: input.requiredReviewTarget,
          requiredRouteId: input.requiredRouteId,
          requiredRouteTransport: input.requiredRouteTransport,
          requiredRouteProvider: input.requiredRouteProvider,
          requiredRouteOwnerPrincipalId: input.requiredRouteOwnerPrincipalId,
          requiredRoutePresetId: input.requiredRoutePresetId,
          requiredRoutePresetRevision: input.requiredRoutePresetRevision,
          authorOriginId: input.authorOriginId,
          activeOriginId: input.activeOriginId ?? input.authorOriginId,
          activeOriginGeneration: input.activeOriginGeneration,
          createdAt: now,
          updatedAt: now,
          lifecycle: "pending",
          runtimeState: "pending",
        };

        db.db
          .insert(workSessions)
          .values({
            id: session.id,
            projectId: session.projectId ?? null,
            workspaceSessionId: session.workspaceSessionId,
            status: session.status,
            runtimeState: session.runtimeState,
            runtimeClassifiedAt: now,
            completionPolicy: session.completionPolicy,
            workflowMode: session.workflowMode,
            reviewEpoch: session.reviewEpoch,
            submittedBy: session.submittedBy,
            ownerContextId: session.ownerContextId ?? null,
            principalId: session.principalId ?? null,
            installationId: deps.installationId ?? null,
            title: session.title ?? null,
            taskKind: session.taskKind ?? null,
            taskContractJson: session.taskContract ? JSON.stringify(session.taskContract) : null,
            auditCoverageJson: initialAuditCoverage ? JSON.stringify(initialAuditCoverage) : null,
            lastConsumedFeedbackId: null,
            lastConsumedReviewEpoch: 0,
            requiredReviewTarget: session.requiredReviewTarget ?? null,
            requiredRouteId: session.requiredRouteId ?? null,
            requiredRouteTransport: session.requiredRouteTransport ?? null,
            requiredRouteProvider: session.requiredRouteProvider ?? null,
            requiredRouteOwnerPrincipalId: session.requiredRouteOwnerPrincipalId ?? null,
            requiredRoutePresetId: session.requiredRoutePresetId ?? null,
            requiredRoutePresetRevision: session.requiredRoutePresetRevision ?? null,
            authorOriginId: session.authorOriginId ?? null,
            activeOriginId: session.activeOriginId ?? null,
            activeOriginGeneration: session.activeOriginGeneration ?? null,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
          })
          .run();

        return session;
      };
      return db.sqlite.inTransaction ? createInner() : db.sqlite.transaction(createInner).immediate();
    },

    updateOriginBinding(
      id: string,
      input: {
        authorOriginId?: string;
        activeOriginId: string;
        activeOriginGeneration: number;
      },
    ): void {
      const now = new Date().toISOString();
      const row = db.db.select({ authorOriginId: workSessions.authorOriginId }).from(workSessions).where(eq(workSessions.id, id)).get();
      if (!row) throw new Error(`Unknown work session: ${id}`);
      // Author origin is immutable once set (P0-2).
      const nextAuthor = row.authorOriginId ?? input.authorOriginId ?? input.activeOriginId;
      db.db.update(workSessions)
        .set({
          authorOriginId: nextAuthor,
          activeOriginId: input.activeOriginId,
          activeOriginGeneration: input.activeOriginGeneration,
          updatedAt: now,
        })
        .where(eq(workSessions.id, id))
        .run();
    },

    adoptReviewContract(
      id: string,
      input: {
        completionPolicy: CompletionPolicy;
        workflowMode: "direct" | "kontrol_enforced";
        requiredReviewTarget?: "webui" | "native_reviewer";
        requiredRouteId?: string;
        requiredRouteTransport?: string;
        requiredRouteProvider?: string;
        requiredRouteOwnerPrincipalId?: string;
        requiredRoutePresetId?: string;
        requiredRoutePresetRevision?: number;
        taskKind?: WorkSessionTaskKind;
        taskContract?: WorkSessionTaskContract;
        baselineSnapshotKind?: string;
        baselineSnapshotRef?: string;
      },
    ): WorkSession {
      const now = new Date().toISOString();
      const runInner = (): WorkSession => {
        const row = db.db.select().from(workSessions).where(eq(workSessions.id, id)).get();
        if (!row) throw new Error(`Unknown work session: ${id}`);
        if (row.status !== "in_progress") {
          throw new Error(`Work session ${id} is ${row.status}; adoption requires status='in_progress'.`);
        }
        // Corrective Review C: Never allow adoption of an already-enforced
        // session to weaken its requiredReviewTarget or drop its requiredRouteId.
        if (row.workflowMode === "kontrol_enforced") {
          if (row.requiredReviewTarget === "webui" && input.requiredReviewTarget && input.requiredReviewTarget !== "webui") {
            throw new Error(`Work session ${id} already enforces reviewTarget='webui'; adoption cannot downgrade it to '${input.requiredReviewTarget}'.`);
          }
          if (row.requiredRouteId && input.requiredRouteId && input.requiredRouteId !== row.requiredRouteId) {
            throw new Error(`Work session ${id} is already bound to required route ${row.requiredRouteId}; adoption cannot replace it.`);
          }
        }
        const updated = db.sqlite.prepare(`
          update work_sessions
             set completion_policy = ?,
                 workflow_mode = ?,
                 required_review_target = ?,
                 required_route_id = ?,
                 required_route_transport = ?,
                 required_route_provider = ?,
                 required_route_owner_principal_id = ?,
                 required_route_preset_id = ?,
                 required_route_preset_revision = ?,
                 task_kind = ?,
                 task_contract_json = ?,
                 baseline_snapshot_kind = coalesce(baseline_snapshot_kind, ?),
                 baseline_snapshot_ref = coalesce(baseline_snapshot_ref, ?),
                 updated_at = ?
           where id = ? and status = 'in_progress'
        `).run(
          input.completionPolicy,
          input.workflowMode,
          input.requiredReviewTarget ?? row.requiredReviewTarget ?? null,
          input.requiredRouteId ?? row.requiredRouteId ?? null,
          input.requiredRouteTransport ?? row.requiredRouteTransport ?? null,
          input.requiredRouteProvider ?? row.requiredRouteProvider ?? null,
          input.requiredRouteOwnerPrincipalId ?? row.requiredRouteOwnerPrincipalId ?? null,
          input.requiredRoutePresetId ?? row.requiredRoutePresetId ?? null,
          input.requiredRoutePresetRevision ?? row.requiredRoutePresetRevision ?? null,
          input.taskKind ?? row.taskKind ?? null,
          input.taskContract ? JSON.stringify(input.taskContract) : row.taskContractJson,
          input.baselineSnapshotKind ?? null,
          input.baselineSnapshotRef ?? null,
          now,
          id,
        );
        if (updated.changes !== 1) {
          throw new Error(`Work session ${id} changed concurrently before adoption could commit.`);
        }
        return enrichSession(db.db.select().from(workSessions).where(eq(workSessions.id, id)).get()!);
      };
      return db.sqlite.inTransaction ? runInner() : db.sqlite.transaction(runInner).immediate();
    },

    get(id: string): WorkSession | undefined {
      const row = db.db.select().from(workSessions).where(eq(workSessions.id, id)).get();
      if (!row) return undefined;
      return enrichSession(row);
    },

    updateAuditCoverage(
      id: string,
      updates: Array<{
        area: string;
        status: AuditAreaStatus;
        evidenceReferences?: string[];
        sourceRevision?: string;
        blockerReason?: string;
      }>,
    ): AuditAreaRecord[] {
      const now = new Date().toISOString();
      return db.sqlite.transaction(() => {
        const row = db.db.select().from(workSessions).where(eq(workSessions.id, id)).get();
        if (!row) throw new Error(`Unknown work session: ${id}`);
        // P0 lifecycle fence: coverage and its evidence are frozen once the
        // session enters review. The reviewer must approve exactly the
        // coverage and evidence projection the submission showed; mutating it
        // afterwards without a new review epoch would invalidate the
        // checkpoint. Terminal sessions are immutable outright.
        const FROZEN_COVERAGE_STATUSES = new Set(["awaiting_review", "in_review", "review_in_progress"]);
        const TERMINAL_COVERAGE_STATUSES = new Set(["completed", "approved", "rejected", "stale", "cancelled", "failed"]);
        if (TERMINAL_COVERAGE_STATUSES.has(row.status)) {
          throw new Error(`Work session ${id} is ${row.status}; its audit coverage is immutable.`);
        }
        if (FROZEN_COVERAGE_STATUSES.has(row.status)) {
          throw new Error(`Work session ${id} is ${row.status}; audit coverage is frozen pending review. Request changes or start a new review epoch to revise coverage.`);
        }
        const existing = parseAuditCoverage(row.auditCoverageJson) ?? [];
        const byArea = new Map<string, AuditAreaRecord>();
        for (const item of existing) {
          byArea.set(item.area, item);
        }
        for (const update of updates) {
          const area = update.area.trim();
          if (!area) continue;
          const prev = byArea.get(area);
          const nextSourceRevision = update.sourceRevision?.trim() || undefined;
          // Exact revision match required: never inherit unversioned evidence
          // into a verified source revision, and never carry evidence across
          // distinct source revisions without explicit revalidation.
          const sameSource = prev !== undefined
            && prev.sourceRevision === nextSourceRevision;
          const mergedEvidence = Array.from(new Set([
            ...(sameSource ? (prev?.evidenceReferences ?? []) : []),
            ...(update.evidenceReferences ?? []).map((e) => e.trim()).filter(Boolean),
          ]));
          byArea.set(area, {
            area,
            status: update.status,
            evidenceReferences: mergedEvidence,
            sourceRevision: nextSourceRevision,
            blockerReason: update.status === "blocked"
              ? (update.blockerReason?.trim() || prev?.blockerReason)
              : undefined,
            updatedAt: now,
          });
        }
        const next = [...byArea.values()];
        db.db.update(workSessions)
          .set({ auditCoverageJson: JSON.stringify(next), updatedAt: now })
          .where(eq(workSessions.id, id))
          .run();
        return next;
      }).immediate();
    },

    listByWorkspace(workspaceSessionId: string, limit = 10): WorkSession[] {
      const projectId = projectIdForWorkspace(workspaceSessionId);
      const rows = db.db
        .select()
        .from(workSessions)
        .where(projectId ? eq(workSessions.projectId, projectId) : eq(workSessions.workspaceSessionId, workspaceSessionId))
        .orderBy(desc(workSessions.updatedAt))
        .limit(limit)
        .all();
      return rows.map((row) => enrichSession(row));
    },

    updateStatus(id: string, status: WorkSessionStatus): void {
      const now = new Date().toISOString();
      const terminal = isTerminalStatus(status);
      const runtimeState = terminal
        ? "archived"
        : status === "awaiting_review" || status === "review_in_progress"
          ? "parked"
          : status === "changes_requested"
            ? "detached"
            : "pending";
      // Atomically persist the terminal work-session transition alongside
      // lease cleanup fencing and complete review route/thread/turn/grant
      // closure in ONE SQLite transaction so a terminal session can never
      // retain an active route, thread, browser turn, or session authority.
      db.sqlite.transaction(() => {
        db.db
          .update(workSessions)
          .set({
            status,
            runtimeState,
            runtimeClassifiedAt: now,
            updatedAt: now,
            // P0: terminal_at is set once and never overwritten — retention ages
            // from the real terminal moment.
            ...(terminal ? { terminalAt: now } : {}),
          })
          .where(eq(workSessions.id, id))
          .run();
        if (terminal) {
          markWorkspaceLeaseCleanupPending(id);
          closeReviewAuthorityForTerminalSession(db, id, now);
        }
      })();
      if (terminal) {
        // Fence the checkout lease until owned child processes are confirmed
        // stopped. Without an onTerminal observer there is nothing to confirm
        // against, so release immediately (legacy behavior for bare stores).
        if (!onTerminal) {
          releaseWorkspaceLeasesForSession(id);
        } else {
          try {
            void Promise.resolve(onTerminal(id))
              .then(() => releaseWorkspaceLeasesForSession(id))
              .catch((error) => onTerminalFailure?.(id, error));
          } catch (error) {
            onTerminalFailure?.(id, error);
          }
        }
      }
    },
  };
}

export type WorkSessionStore = ReturnType<typeof createWorkSessionStore>;
