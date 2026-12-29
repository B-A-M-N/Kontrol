/**
 * Durable ACP run store, dispatch-attempt tracking, and initial-dispatch
 * reservation store.
 */
import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import { brandRunId, brandWorkSessionId, brandWorkspaceId } from "../../branded.js";
import type { DatabaseHandle } from "../../db/client.js";
import { acpRunDispatchAttempts, acpRuns, initialDispatchReservations } from "../../db/schema.js";
import {
  rowToPersistentRun,
  runUpdateValues,
  type PersistentAcpDispatchAttempt,
  type PersistentAcpRun,
} from "./types.js";

export function createAcpRunStore(database: DatabaseHandle) {
  function createRun(input: {
    agentName: string;
    agentId?: string;
    workspaceSessionId?: string;
    workSessionId?: string;
    inputTask?: string;
    inputPreview?: string;
    webhookUrl?: string;
    status?: string;
    remoteRunId?: string;
    attemptNumber?: number;
    scheduledExecutionMode?: string;
  }): PersistentAcpRun {
    const now = new Date().toISOString();
    const runId = `acp_run_${randomUUID()}`;
    const run: PersistentAcpRun = {
      runId: brandRunId(runId),
      agentName: input.agentName,
      agentId: input.agentId,
      workspaceSessionId: input.workspaceSessionId ? brandWorkspaceId(input.workspaceSessionId) : undefined,
      workSessionId: input.workSessionId ? brandWorkSessionId(input.workSessionId) : undefined,
      remoteRunId: input.remoteRunId,
      attemptNumber: input.attemptNumber ?? 1,
      scheduledExecutionMode: input.scheduledExecutionMode,
      status: input.status ?? "created",
      inputTask: input.inputTask,
      inputTaskSha256: input.inputTask === undefined
        ? undefined
        : createHash("sha256").update(input.inputTask).digest("hex"),
      inputPreview: input.inputPreview,
      webhookUrl: input.webhookUrl,
      webhookDelivered: false,
      createdAt: now,
    };

    database.db
      .insert(acpRuns)
      .values({
        runId: run.runId,
        agentName: run.agentName,
        agentId: run.agentId ?? null,
        workspaceSessionId: run.workspaceSessionId ?? null,
        workSessionId: run.workSessionId ?? null,
        remoteRunId: run.remoteRunId ?? null,
        attemptNumber: run.attemptNumber,
        scheduledExecutionMode: run.scheduledExecutionMode ?? null,
        status: run.status,
        inputTask: run.inputTask ?? null,
        inputTaskSha256: run.inputTaskSha256 ?? null,
        inputPreview: run.inputPreview ?? null,
        outputPreview: null,
        outputJson: null,
        errorMessage: null,
        webhookUrl: run.webhookUrl ?? null,
        webhookDelivered: 0,
        lastHeartbeatAt: null,
        workerLeaseUntil: null,
        createdAt: run.createdAt,
        finishedAt: null,
      })
      .run();

    return run;
  }

  function updateRun(runId: string, updates: Partial<PersistentAcpRun>): void {
    const values = runUpdateValues(updates);
    if (Object.keys(values).length === 0) return;
    database.db.update(acpRuns).set(values).where(eq(acpRuns.runId, runId)).run();
  }

  function updateRunIfCurrent(
    runId: string,
    expected: { status: string; attemptNumber: number },
    updates: Partial<PersistentAcpRun>,
  ): boolean {
    const values = runUpdateValues(updates);
    if (Object.keys(values).length === 0) return true;
    const result = database.db
      .update(acpRuns)
      .set(values)
      .where(and(
        eq(acpRuns.runId, runId),
        eq(acpRuns.status, expected.status),
        eq(acpRuns.attemptNumber, expected.attemptNumber),
      ))
      .run();
    return result.changes > 0;
  }

  function getRun(runId: string): PersistentAcpRun | undefined {
    const row = database.db.select().from(acpRuns).where(eq(acpRuns.runId, runId)).get();
    return row ? rowToPersistentRun(row) : undefined;
  }

  function getRunByWorkSessionId(workSessionId: string): PersistentAcpRun | undefined {
    const row = database.db
      .select()
      .from(acpRuns)
      .where(eq(acpRuns.workSessionId, workSessionId))
      .orderBy(desc(acpRuns.createdAt))
      .limit(1)
      .get();
    return row ? rowToPersistentRun(row) : undefined;
  }

  function getDispatchAttemptByIdempotencyKey(key: string): PersistentAcpDispatchAttempt | undefined {
    const row = database.db
      .select()
      .from(acpRunDispatchAttempts)
      .where(eq(acpRunDispatchAttempts.dispatchIdempotencyKey, key))
      .limit(1)
      .get();
    if (!row) return undefined;
    return {
      dispatchIdempotencyKey: row.dispatchIdempotencyKey,
      runId: row.runId,
      agentId: row.agentId ?? undefined,
      attemptNumber: row.attemptNumber,
      remoteRunId: row.remoteRunId ?? undefined,
      status: row.status,
      executionIdentityJson: row.executionIdentityJson ?? undefined,
      executionIdentitySha256: row.executionIdentitySha256 ?? undefined,
      executionIdentitySource: (row.executionIdentitySource as PersistentAcpDispatchAttempt["executionIdentitySource"]) ?? undefined,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  function getRunByDispatchIdempotencyKey(key: string): PersistentAcpRun | undefined {
    const attempt = getDispatchAttemptByIdempotencyKey(key);
    if (!attempt) return undefined;
    const run = getRun(attempt.runId);
    return run ? { ...run, attemptNumber: attempt.attemptNumber, remoteRunId: attempt.remoteRunId ?? run.remoteRunId } : undefined;
  }

  function getInitialDispatchReservation(reservationKey: string): { workSessionId: string; taskFingerprint: string } | undefined {
    const row = database.db.select().from(initialDispatchReservations)
      .where(eq(initialDispatchReservations.reservationKey, reservationKey)).limit(1).get();
    return row ? { workSessionId: row.workSessionId, taskFingerprint: row.taskFingerprint } : undefined;
  }

  function bindInitialDispatchReservation(input: { reservationKey: string; workSessionId: string; taskFingerprint: string }): { workSessionId: string; created: boolean } {
    const now = new Date().toISOString();
    return database.sqlite.transaction(() => {
      const prior = database.db.select().from(initialDispatchReservations)
        .where(eq(initialDispatchReservations.reservationKey, input.reservationKey)).limit(1).get();
      if (prior) {
        if (prior.taskFingerprint !== input.taskFingerprint) {
          throw new Error("clientMutationId was already used with different task content for this owner and workspace; refusing to bind a second session.");
        }
        return { workSessionId: prior.workSessionId, created: false };
      }
      database.db.insert(initialDispatchReservations).values({
        reservationKey: input.reservationKey,
        workSessionId: input.workSessionId,
        taskFingerprint: input.taskFingerprint,
        createdAt: now,
        updatedAt: now,
      }).run();
      return { workSessionId: input.workSessionId, created: true };
    })();
  }

  function listDispatchAttemptsForRun(runId: string): PersistentAcpDispatchAttempt[] {
    return database.db.select().from(acpRunDispatchAttempts)
      .where(eq(acpRunDispatchAttempts.runId, runId))
      .orderBy(asc(acpRunDispatchAttempts.attemptNumber), asc(acpRunDispatchAttempts.createdAt))
      .all()
      .map((row) => ({
        dispatchIdempotencyKey: row.dispatchIdempotencyKey,
        runId: row.runId,
        agentId: row.agentId ?? undefined,
        attemptNumber: row.attemptNumber,
        remoteRunId: row.remoteRunId ?? undefined,
        status: row.status,
        executionIdentityJson: row.executionIdentityJson ?? undefined,
        executionIdentitySha256: row.executionIdentitySha256 ?? undefined,
        executionIdentitySource: (row.executionIdentitySource as PersistentAcpDispatchAttempt["executionIdentitySource"]) ?? undefined,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }));
  }

  function getLatestDispatchAttemptForRun(runId: string): PersistentAcpDispatchAttempt | undefined {
    const row = database.db.select().from(acpRunDispatchAttempts)
      .where(eq(acpRunDispatchAttempts.runId, runId))
      .orderBy(desc(acpRunDispatchAttempts.attemptNumber), desc(acpRunDispatchAttempts.createdAt))
      .limit(1)
      .get();
    return row ? {
      dispatchIdempotencyKey: row.dispatchIdempotencyKey,
      runId: row.runId,
      agentId: row.agentId ?? undefined,
      attemptNumber: row.attemptNumber,
      remoteRunId: row.remoteRunId ?? undefined,
      status: row.status,
      executionIdentityJson: row.executionIdentityJson ?? undefined,
      executionIdentitySha256: row.executionIdentitySha256 ?? undefined,
      executionIdentitySource: (row.executionIdentitySource as PersistentAcpDispatchAttempt["executionIdentitySource"]) ?? undefined,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    } : undefined;
  }

  function beginDispatchAttempt(input: { key: string; runId: string; agentId?: string; attemptNumber: number }): void {
    const now = new Date().toISOString();
    database.sqlite.transaction(() => {
      const prior = database.db.select().from(acpRunDispatchAttempts)
        .where(eq(acpRunDispatchAttempts.dispatchIdempotencyKey, input.key)).limit(1).get();
      if (prior) {
        if (prior.runId !== input.runId || prior.agentId !== (input.agentId ?? null) || prior.attemptNumber !== input.attemptNumber) {
          throw new Error("ACP dispatch idempotency key is already bound to a different execution attempt.");
        }
        return;
      }
      database.db.insert(acpRunDispatchAttempts).values({
        dispatchIdempotencyKey: input.key,
        runId: input.runId,
        agentId: input.agentId ?? null,
        attemptNumber: input.attemptNumber,
        remoteRunId: null,
        status: "dispatching",
        createdAt: now,
        updatedAt: now,
      }).run();
    })();
  }

  function updateDispatchAttempt(key: string, input: {
    status: string;
    remoteRunId?: string;
    attachCancellingRun?: boolean;
    executionIdentityJson?: string;
    executionIdentitySha256?: string;
    executionIdentitySource?: "peer_acceptance" | "peer_replay" | "registry_snapshot" | "legacy";
  }): void {
    const patch: Record<string, unknown> = {
      status: input.status,
      remoteRunId: input.remoteRunId,
      updatedAt: new Date().toISOString(),
    };
    if (input.executionIdentityJson !== undefined) patch.executionIdentityJson = input.executionIdentityJson;
    if (input.executionIdentitySha256 !== undefined) patch.executionIdentitySha256 = input.executionIdentitySha256;
    if (input.executionIdentitySource !== undefined) patch.executionIdentitySource = input.executionIdentitySource;
    database.sqlite.transaction(() => {
      database.db.update(acpRunDispatchAttempts)
        .set(patch)
        .where(eq(acpRunDispatchAttempts.dispatchIdempotencyKey, key))
        .run();
      if (input.attachCancellingRun && input.status === "accepted" && input.remoteRunId) {
        const attempt = getDispatchAttemptByIdempotencyKey(key);
        if (attempt && getLatestDispatchAttemptForRun(attempt.runId)?.dispatchIdempotencyKey === key) {
          // The durable acceptance and cancellation identity must survive a
          // process death as one record; no status or lease transition here.
          updateRunIfCurrent(attempt.runId, { status: "cancelling", attemptNumber: attempt.attemptNumber },
            { remoteRunId: input.remoteRunId });
        }
      }
    })();
  }

  function listRuns(workspaceSessionId?: string, limit = 20): PersistentAcpRun[] {
    let query = database.db
      .select()
      .from(acpRuns)
      .orderBy(desc(acpRuns.createdAt))
      .limit(limit);
    if (workspaceSessionId) {
      query = query.where(eq(acpRuns.workspaceSessionId, workspaceSessionId)) as typeof query;
    }
    return query.all().map(rowToPersistentRun);
  }

  return {
    createRun,
    updateRun,
    updateRunIfCurrent,
    getRun,
    getRunByWorkSessionId,
    getRunByDispatchIdempotencyKey,
    getDispatchAttemptByIdempotencyKey,
    getInitialDispatchReservation,
    bindInitialDispatchReservation,
    listDispatchAttemptsForRun,
    getLatestDispatchAttemptForRun,
    beginDispatchAttempt,
    updateDispatchAttempt,
    listRuns,
  };
}
