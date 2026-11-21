/**
 * Durable SQLite store for supervisor semantic decisions (P0-3: atomic CAS).
 *
 * Legal monotonic state machine:
 *   pending    -> dispatched | completed | failed | superseded
 *   dispatched -> completed  | failed    | superseded
 *   completed  -> IMMUTABLE
 *   superseded -> IMMUTABLE
 *   failed     -> explicit redrive only
 *
 * Never persists API keys, authorization headers, or secret-bearing env vars.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { supervisorDecisionInputs, supervisorModelDecisions, type SupervisorModelDecisionRow } from "../db/schema.js";
import type { WorkspaceSnapshotKind } from "../review-checkpoints.js";
import { normalizeSupervisorDecisionMode, type SupervisorDecisionMode } from "../supervisor-runs.js";
import type {
  CloudSupervisorDecision,
  ModelDecisionDispatchState,
  SupervisorModelDecisionProjection,
  SupervisorModelDecisionRecord,
  SupervisorModelFailureCategory,
} from "./types.js";

export interface CreateModelDecisionInput {
  supervisorRunId: string;
  workSessionId: string;
  missionId: string;
  supervisorRevision: number;
  cycleNumber: number;
  submissionId: string;
  reviewEpoch: number;
  snapshotKind?: WorkspaceSnapshotKind;
  snapshotRef?: string;
  diffSha256?: string;
  decisionMode: SupervisorDecisionMode;
  provider: string;
  endpointIdentity: string;
  model: string;
  promptSchemaVersion: string;
  inputSha256: string;
  /** Exact canonical JSON payload persisted immutably at decision creation (P0). */
  canonicalInputJson?: string;
  logicalRequestKey: string;
  inspectionComplete: boolean;
  inputTruncated: boolean;
}

export type CommitDecisionResult =
  | { status: "committed"; decision: SupervisorModelDecisionRecord }
  | { status: "already_committed"; decision: SupervisorModelDecisionRecord }
  | { status: "conflict"; decision: SupervisorModelDecisionRecord }
  | { status: "superseded"; decision?: SupervisorModelDecisionRecord }
  | { status: "failed_state"; decision: SupervisorModelDecisionRecord };

export interface SupervisorModelDecisionStore {
  getById(id: string): SupervisorModelDecisionRecord | undefined;
  getByLogicalKey(logicalRequestKey: string): SupervisorModelDecisionRecord | undefined;
  getLatestForRun(supervisorRunId: string): SupervisorModelDecisionRecord | undefined;
  getLatestForWorkSession(workSessionId: string): SupervisorModelDecisionRecord | undefined;
  /** Load the exact immutable canonical input persisted at decision creation (P0). */
  getPersistedInput(decisionId: string): { canonicalInputJson: string; canonicalInputBytes: number; inputSha256: string; createdAt: string } | undefined;
  createOrGet(input: CreateModelDecisionInput): SupervisorModelDecisionRecord;
  recordAttemptStart(id: string): SupervisorModelDecisionRecord | undefined;
  recordInputDelivery(id: string, input: {
    inputSha256: string;
    attemptId: string;
  }): SupervisorModelDecisionRecord | undefined;
  recordDispatched(id: string): SupervisorModelDecisionRecord | undefined;
  /** Atomic CAS commit: only transitions from pending/dispatched -> completed once. */
  commitDecision(input: {
    id: string;
    expectedStates?: ReadonlyArray<"pending" | "dispatched">;
    providerResponseId?: string;
    responseSha256: string;
    normalizedDecision: CloudSupervisorDecision;
  }): CommitDecisionResult;
  /** Backwards-compatible wrapper around commitDecision. */
  recordCompleted(id: string, input: {
    providerResponseId?: string;
    responseSha256: string;
    normalizedDecision: CloudSupervisorDecision;
  }): SupervisorModelDecisionRecord | undefined;
  recordFailed(id: string, input: {
    category: SupervisorModelFailureCategory;
    error: string;
    providerResponseId?: string;
    responseSha256?: string;
  }): SupervisorModelDecisionRecord | undefined;
  markSuperseded(id: string, reason: string): SupervisorModelDecisionRecord | undefined;
  projectLatestForWorkSession(workSessionId: string): SupervisorModelDecisionProjection | undefined;
}

function rowToRecord(row: SupervisorModelDecisionRow): SupervisorModelDecisionRecord {
  let normalizedDecision: CloudSupervisorDecision | undefined;
  if (row.normalizedDecisionJson) {
    try {
      normalizedDecision = JSON.parse(row.normalizedDecisionJson) as CloudSupervisorDecision;
    } catch {
      normalizedDecision = undefined;
    }
  }
  return {
    id: row.id,
    supervisorRunId: row.supervisorRunId,
    workSessionId: row.workSessionId,
    missionId: row.missionId,
    supervisorRevision: row.supervisorRevision,
    cycleNumber: row.cycleNumber,
    submissionId: row.submissionId,
    reviewEpoch: row.reviewEpoch,
    snapshotKind: row.snapshotKind === "git" || row.snapshotKind === "filesystem" ? row.snapshotKind : undefined,
    snapshotRef: row.snapshotRef ?? undefined,
    diffSha256: row.diffSha256 ?? undefined,
    decisionMode: normalizeSupervisorDecisionMode(row.decisionMode),
    provider: row.provider,
    endpointIdentity: row.endpointIdentity,
    model: row.model,
    promptSchemaVersion: row.promptSchemaVersion,
    inputSha256: row.inputSha256,
    logicalRequestKey: row.logicalRequestKey,
    inspectionComplete: row.inspectionComplete === 1,
    inputTruncated: row.inputTruncated === 1,
    inputDeliveredAt: row.inputDeliveredAt ?? undefined,
    inputDeliveredSha256: row.inputDeliveredSha256 ?? undefined,
    inputDeliveryAttemptId: row.inputDeliveryAttemptId ?? undefined,
    dispatchState: row.dispatchState as ModelDecisionDispatchState,
    attemptCount: row.attemptCount,
    providerResponseId: row.providerResponseId ?? undefined,
    responseSha256: row.responseSha256 ?? undefined,
    normalizedDecision,
    lastErrorCategory: (row.lastErrorCategory ?? undefined) as SupervisorModelFailureCategory | undefined,
    lastError: row.lastError ?? undefined,
    createdAt: row.createdAt,
    startedAt: row.startedAt ?? undefined,
    sentAt: row.sentAt ?? undefined,
    completedAt: row.completedAt ?? undefined,
    updatedAt: row.updatedAt,
  };
}

export function createSupervisorModelDecisionStore(database: DatabaseHandle): SupervisorModelDecisionStore {
  const now = () => new Date().toISOString();

  function getById(id: string): SupervisorModelDecisionRecord | undefined {
    const row = database.db.select().from(supervisorModelDecisions).where(eq(supervisorModelDecisions.id, id)).get();
    return row ? rowToRecord(row) : undefined;
  }

  function getByLogicalKey(logicalRequestKey: string): SupervisorModelDecisionRecord | undefined {
    const row = database.db.select().from(supervisorModelDecisions).where(eq(supervisorModelDecisions.logicalRequestKey, logicalRequestKey)).get();
    return row ? rowToRecord(row) : undefined;
  }

  function getLatestForRun(supervisorRunId: string): SupervisorModelDecisionRecord | undefined {
    const row = database.db.select().from(supervisorModelDecisions)
      .where(eq(supervisorModelDecisions.supervisorRunId, supervisorRunId))
      .orderBy(desc(supervisorModelDecisions.createdAt), desc(supervisorModelDecisions.id))
      .limit(1)
      .get();
    return row ? rowToRecord(row) : undefined;
  }

  function getLatestForWorkSession(workSessionId: string): SupervisorModelDecisionRecord | undefined {
    const row = database.db.select().from(supervisorModelDecisions)
      .where(eq(supervisorModelDecisions.workSessionId, workSessionId))
      .orderBy(desc(supervisorModelDecisions.createdAt), desc(supervisorModelDecisions.id))
      .limit(1)
      .get();
    return row ? rowToRecord(row) : undefined;
  }

  function commitDecision(input: {
    id: string;
    expectedStates?: ReadonlyArray<"pending" | "dispatched">;
    providerResponseId?: string;
    responseSha256: string;
    normalizedDecision: CloudSupervisorDecision;
  }): CommitDecisionResult {
    const allowedStates = input.expectedStates?.length ? [...input.expectedStates] : ["pending", "dispatched"];
    const time = now();
    return database.sqlite.transaction(() => {
      const updated = database.db.update(supervisorModelDecisions).set({
        dispatchState: "completed",
        providerResponseId: input.providerResponseId ?? null,
        responseSha256: input.responseSha256,
        normalizedDecisionJson: JSON.stringify(input.normalizedDecision),
        lastErrorCategory: null,
        lastError: null,
        completedAt: time,
        updatedAt: time,
      }).where(and(
        eq(supervisorModelDecisions.id, input.id),
        inArray(supervisorModelDecisions.dispatchState, allowedStates),
      )).run();

      const reloaded = getById(input.id);
      if (updated.changes === 1 && reloaded) {
        return { status: "committed", decision: reloaded } as const;
      }
      if (!reloaded || reloaded.dispatchState === "superseded") {
        return { status: "superseded", decision: reloaded } as const;
      }
      if (reloaded.dispatchState === "completed") {
        if (reloaded.responseSha256 === input.responseSha256) {
          return { status: "already_committed", decision: reloaded } as const;
        }
        return { status: "conflict", decision: reloaded } as const;
      }
      return { status: "failed_state", decision: reloaded } as const;
    })();
  }

  return {
    getById,
    getByLogicalKey,
    getLatestForRun,
    getLatestForWorkSession,

    getPersistedInput(decisionId) {
      const row = database.db.select().from(supervisorDecisionInputs)
        .where(eq(supervisorDecisionInputs.decisionId, decisionId))
        .get();
      if (!row) return undefined;
      return {
        canonicalInputJson: row.canonicalInputJson,
        canonicalInputBytes: row.canonicalInputBytes,
        inputSha256: row.inputSha256,
        createdAt: row.createdAt,
      };
    },

    createOrGet(input) {
      const existing = getByLogicalKey(input.logicalRequestKey);
      if (existing) return existing;
      const time = now();
      const id = `smd_${randomUUID()}`;
      return database.sqlite.transaction(() => {
        database.db.insert(supervisorModelDecisions).values({
          id,
          supervisorRunId: input.supervisorRunId,
          workSessionId: input.workSessionId,
          missionId: input.missionId,
          supervisorRevision: input.supervisorRevision,
          cycleNumber: input.cycleNumber,
          submissionId: input.submissionId,
          reviewEpoch: input.reviewEpoch,
          snapshotKind: input.snapshotKind ?? null,
          snapshotRef: input.snapshotRef ?? null,
          diffSha256: input.diffSha256 ?? null,
          decisionMode: input.decisionMode,
          provider: input.provider,
          endpointIdentity: input.endpointIdentity,
          model: input.model,
          promptSchemaVersion: input.promptSchemaVersion,
          inputSha256: input.inputSha256,
          logicalRequestKey: input.logicalRequestKey,
          inspectionComplete: input.inspectionComplete ? 1 : 0,
          inputTruncated: input.inputTruncated ? 1 : 0,
          dispatchState: "pending",
          attemptCount: 0,
          createdAt: time,
          updatedAt: time,
        }).onConflictDoNothing().run();
        const persisted = getByLogicalKey(input.logicalRequestKey)!;
        if (input.canonicalInputJson !== undefined) {
          database.db.insert(supervisorDecisionInputs).values({
            decisionId: persisted.id,
            canonicalInputJson: input.canonicalInputJson,
            canonicalInputBytes: Buffer.byteLength(input.canonicalInputJson, "utf8"),
            inputSha256: input.inputSha256,
            createdAt: time,
          }).onConflictDoNothing().run();
        }
        return persisted;
      })();
    },

    recordAttemptStart(id) {
      const time = now();
      database.db.update(supervisorModelDecisions).set({
        attemptCount: sql`${supervisorModelDecisions.attemptCount} + 1`,
        startedAt: time,
        updatedAt: time,
      }).where(and(
        eq(supervisorModelDecisions.id, id),
        inArray(supervisorModelDecisions.dispatchState, ["pending", "dispatched"]),
      )).run();
      return getById(id);
    },

    recordInputDelivery(id, input) {
      const time = now();
      database.db.update(supervisorModelDecisions).set({
        inputDeliveredAt: time,
        inputDeliveredSha256: input.inputSha256,
        inputDeliveryAttemptId: input.attemptId,
        updatedAt: time,
      }).where(and(
        eq(supervisorModelDecisions.id, id),
        inArray(supervisorModelDecisions.dispatchState, ["pending", "dispatched"]),
      )).run();
      return getById(id);
    },

    recordDispatched(id) {
      const time = now();
      database.db.update(supervisorModelDecisions).set({
        dispatchState: "dispatched",
        sentAt: time,
        updatedAt: time,
      }).where(and(
        eq(supervisorModelDecisions.id, id),
        eq(supervisorModelDecisions.dispatchState, "pending"),
      )).run();
      return getById(id);
    },

    commitDecision,

    recordCompleted(id, input) {
      const result = commitDecision({ id, ...input });
      return result.decision;
    },

    recordFailed(id, input) {
      const time = now();
      database.db.update(supervisorModelDecisions).set({
        dispatchState: "failed",
        lastErrorCategory: input.category,
        lastError: input.error.slice(0, 1_000),
        providerResponseId: input.providerResponseId ?? null,
        responseSha256: input.responseSha256 ?? null,
        updatedAt: time,
      }).where(and(
        eq(supervisorModelDecisions.id, id),
        inArray(supervisorModelDecisions.dispatchState, ["pending", "dispatched"]),
      )).run();
      return getById(id);
    },

    markSuperseded(id, reason) {
      const time = now();
      database.db.update(supervisorModelDecisions).set({
        dispatchState: "superseded",
        lastError: reason.slice(0, 1_000),
        updatedAt: time,
      }).where(and(
        eq(supervisorModelDecisions.id, id),
        inArray(supervisorModelDecisions.dispatchState, ["pending", "dispatched"]),
      )).run();
      return getById(id);
    },

    projectLatestForWorkSession(workSessionId): SupervisorModelDecisionProjection | undefined {
      const latest = getLatestForWorkSession(workSessionId);
      if (!latest) return undefined;
      return {
        decisionId: latest.id,
        provider: latest.provider,
        model: latest.model,
        dispatchState: latest.dispatchState,
        decision: latest.normalizedDecision?.decision,
        summary: latest.normalizedDecision?.summary,
        completedAt: latest.completedAt,
        updatedAt: latest.updatedAt,
        attemptCount: latest.attemptCount,
        lastErrorCategory: latest.lastErrorCategory,
        inspectionComplete: latest.inspectionComplete,
        inputTruncated: latest.inputTruncated,
        inputDelivered: Boolean(latest.inputDeliveredSha256 && latest.inputDeliveredSha256 === latest.inputSha256),
        inputDeliveredAt: latest.inputDeliveredAt,
        inputDeliveryAttemptId: latest.inputDeliveryAttemptId,
        routingAction: latest.normalizedDecision?.routing?.action,
        selectedAgentId: latest.normalizedDecision?.routing?.targetAgentId,
      };
    },
  };
}
