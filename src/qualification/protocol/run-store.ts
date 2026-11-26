/**
 * Durable SQLite registry of explicit qualification fixtures (`qualification_runs`).
 *
 * Enforces Q-001/Q-008 (idempotent admission bound to canonical requestFingerprint),
 * Q-002 (rejects ordinary production work sessions), Q-003/Q-007 (immutable admission
 * subject), Q-004/Q-009 (independent executionStatus vs observable fixtureLifecycle +
 * cleanupErrors), and Q-011 (resumable admissionPhase).
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../../db/client.js";
import { qualificationRuns, type QualificationRunRow } from "../../db/schema.js";
import type { WebUiConversationMode } from "../../webui-projects/types.js";
import type {
  DurableQualificationRecord,
  QualificationAdmissionPhase,
  QualificationExecutionStatus,
  QualificationFixtureLifecycle,
  WebUiQualificationProtocol,
  WebUiQualificationRun,
} from "./types.js";

function parseCleanupErrors(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function rowToRecord(row: QualificationRunRow): DurableQualificationRecord {
  let finalResult: WebUiQualificationRun | undefined;
  if (row.finalResultJson) {
    try {
      finalResult = JSON.parse(row.finalResultJson) as WebUiQualificationRun;
    } catch {
      finalResult = undefined;
    }
  }
  return {
    qualificationId: row.qualificationId,
    workSessionId: row.workSessionId,
    workspaceSessionId: row.workspaceSessionId,
    ownerPrincipalId: row.ownerPrincipalId,
    kind: row.kind,
    ...(row.protocol ? { protocol: row.protocol as WebUiQualificationProtocol } : {}),
    ...(row.clientMutationId ? { clientMutationId: row.clientMutationId } : {}),
    ...(row.requestFingerprint ? { requestFingerprint: row.requestFingerprint } : {}),
    admissionPhase: (row.admissionPhase as QualificationAdmissionPhase | null) ?? "active",
    admissionBuildId: row.admissionBuildId,
    admissionToolSurfaceVersion: row.admissionToolSurfaceVersion,
    admissionSubjectFingerprint: row.admissionSubjectFingerprint,
    ...(row.provider ? { provider: row.provider } : {}),
    ...(row.browserProfileId ? { browserProfileId: row.browserProfileId } : {}),
    ...(row.conversationMode ? { conversationMode: row.conversationMode as WebUiConversationMode } : {}),
    ...(row.settlementMode === "reviewer_only" || row.settlementMode === "delivery_scoped_client"
      ? { settlementMode: row.settlementMode }
      : {}),
    ...(row.expectedReturnPathPrincipalId ? { expectedReturnPathPrincipalId: row.expectedReturnPathPrincipalId } : {}),
    ...(row.expectedConnectorIdentity ? { expectedConnectorIdentity: row.expectedConnectorIdentity } : {}),
    executionStatus: row.executionStatus as QualificationExecutionStatus,
    fixtureLifecycle: row.fixtureLifecycle as QualificationFixtureLifecycle,
    cleanupErrors: parseCleanupErrors(row.cleanupErrorsJson),
    ...(row.blockedReason ? { blockedReason: row.blockedReason } : {}),
    ...(row.detail ? { detail: row.detail } : {}),
    ...(finalResult ? { finalResult } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.finalizedAt ? { finalizedAt: row.finalizedAt } : {}),
    ...(row.cleanedAt ? { cleanedAt: row.cleanedAt } : {}),
  };
}

export function createQualificationRunStore(database: DatabaseHandle) {
  function get(qualificationId: string): DurableQualificationRecord | undefined {
    const row = database.db
      .select()
      .from(qualificationRuns)
      .where(eq(qualificationRuns.qualificationId, qualificationId))
      .get();
    return row ? rowToRecord(row) : undefined;
  }

  function findByClientMutationId(
    ownerPrincipalId: string,
    clientMutationId: string,
  ): DurableQualificationRecord | undefined {
    const row = database.db
      .select()
      .from(qualificationRuns)
      .where(and(
        eq(qualificationRuns.ownerPrincipalId, ownerPrincipalId),
        eq(qualificationRuns.clientMutationId, clientMutationId),
      ))
      .get();
    return row ? rowToRecord(row) : undefined;
  }

  function listCleanupPending(): DurableQualificationRecord[] {
    return database.db
      .select()
      .from(qualificationRuns)
      .where(eq(qualificationRuns.fixtureLifecycle, "cleanup_pending"))
      .all()
      .map(rowToRecord);
  }

  function create(input: {
    qualificationId: string;
    workSessionId: string;
    workspaceSessionId: string;
    ownerPrincipalId: string;
    kind: string;
    protocol?: WebUiQualificationProtocol;
    clientMutationId?: string;
    requestFingerprint?: string;
    admissionPhase?: QualificationAdmissionPhase;
    admissionBuildId: string;
    admissionToolSurfaceVersion: string;
    admissionSubjectFingerprint: string;
    provider?: string;
    browserProfileId?: string;
    conversationMode?: WebUiConversationMode;
    settlementMode?: "reviewer_only" | "delivery_scoped_client";
    expectedReturnPathPrincipalId?: string;
    expectedConnectorIdentity?: string;
  }): DurableQualificationRecord {
    const now = new Date().toISOString();
    database.db.insert(qualificationRuns).values({
      qualificationId: input.qualificationId,
      workSessionId: input.workSessionId,
      workspaceSessionId: input.workspaceSessionId,
      ownerPrincipalId: input.ownerPrincipalId,
      kind: input.kind,
      protocol: input.protocol ?? null,
      clientMutationId: input.clientMutationId ?? null,
      requestFingerprint: input.requestFingerprint ?? null,
      admissionPhase: input.admissionPhase ?? "reserved",
      admissionBuildId: input.admissionBuildId,
      admissionToolSurfaceVersion: input.admissionToolSurfaceVersion,
      admissionSubjectFingerprint: input.admissionSubjectFingerprint,
      provider: input.provider ?? null,
      browserProfileId: input.browserProfileId ?? null,
      conversationMode: input.conversationMode ?? null,
      settlementMode: input.settlementMode ?? null,
      expectedReturnPathPrincipalId: input.expectedReturnPathPrincipalId ?? null,
      expectedConnectorIdentity: input.expectedConnectorIdentity ?? null,
      executionStatus: "pending",
      fixtureLifecycle: "active",
      cleanupErrorsJson: null,
      blockedReason: null,
      detail: null,
      finalResultJson: null,
      createdAt: now,
      updatedAt: now,
      finalizedAt: null,
      cleanedAt: null,
    }).run();
    return get(input.qualificationId)!;
  }

  function updateAdmissionPhase(
    qualificationId: string,
    phase: QualificationAdmissionPhase,
  ): DurableQualificationRecord | undefined {
    const existing = get(qualificationId);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    database.db.update(qualificationRuns).set({
      admissionPhase: phase,
      updatedAt: now,
    }).where(eq(qualificationRuns.qualificationId, qualificationId)).run();
    return get(qualificationId);
  }

  function recordOutcome(
    qualificationId: string,
    input: {
      executionStatus: QualificationExecutionStatus;
      blockedReason?: string;
      detail?: string;
      finalResult?: WebUiQualificationRun;
      finalized?: boolean;
    },
  ): DurableQualificationRecord | undefined {
    const existing = get(qualificationId);
    if (!existing) return undefined;
    // Q-004: Once finalized as `passed`, outcome is immutable and can never be overwritten.
    if (existing.executionStatus === "passed" && input.executionStatus !== "passed") {
      return existing;
    }
    const now = new Date().toISOString();
    database.db.update(qualificationRuns).set({
      executionStatus: input.executionStatus,
      blockedReason: input.blockedReason ?? null,
      detail: input.detail ?? existing.detail ?? null,
      ...(input.finalResult ? { finalResultJson: JSON.stringify(input.finalResult) } : {}),
      ...(input.finalized ? { finalizedAt: existing.finalizedAt ?? now } : {}),
      updatedAt: now,
    }).where(eq(qualificationRuns.qualificationId, qualificationId)).run();
    return get(qualificationId);
  }

  function updateFixtureLifecycle(
    qualificationId: string,
    lifecycle: QualificationFixtureLifecycle,
    cleanupErrors?: readonly string[],
  ): DurableQualificationRecord | undefined {
    const existing = get(qualificationId);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    const cleanErrors = cleanupErrors ? [...cleanupErrors] : undefined;
    database.db.update(qualificationRuns).set({
      fixtureLifecycle: lifecycle,
      ...(cleanErrors !== undefined ? { cleanupErrorsJson: cleanErrors.length > 0 ? JSON.stringify(cleanErrors) : null } : {}),
      ...(lifecycle === "cleaned" ? { cleanedAt: existing.cleanedAt ?? now, cleanupErrorsJson: null } : {}),
      updatedAt: now,
    }).where(eq(qualificationRuns.qualificationId, qualificationId)).run();
    return get(qualificationId);
  }

  return {
    get,
    findByClientMutationId,
    listCleanupPending,
    create,
    updateAdmissionPhase,
    recordOutcome,
    updateFixtureLifecycle,
  };
}
