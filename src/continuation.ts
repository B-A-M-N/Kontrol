import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt, ne, or } from "drizzle-orm";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import { continuations, type ContinuationRow } from "./db/schema.js";
import { enqueueExternalWorkflowEvent } from "./reviewer-invocation/external-events.js";
import type { ContinuationTargetKind } from "./mcp-origin/types.js";
import { isMigrationConflictBlocked } from "./mcp-origin/migration-conflicts.js";
import { evaluateAdmissionExecutionEligibility } from "./mcp-origin/admission-reservations.js";

/**
 * Continuation — durable review-to-agent handoff packet.
 *
 * Status lifecycle: pending → claimed → delivered → completed
 */

export type ContinuationStatus = "pending" | "claimed" | "reconciliation_required" | "dispatched" | "completed" | "superseded";
export type AllowedNextActionsSource = "reviewer_explicit" | "server_default" | "legacy_unspecified";

export interface Continuation {
  id: string;
  sessionId: string;
  reviewId: string;
  feedbackEventId: string;
  reviewEpoch: number;
  verdict: string;
  requiredActions: string[];
  allowedNextActions: string[];
  allowedNextActionsSource: AllowedNextActionsSource;
  reviewedDiffHash?: string;
  feedbackSummary?: string;
  resumeInstructions?: string;
  status: ContinuationStatus;
  target?: string;
  claimOwner?: string;
  claimedAt?: string;
  promptText: string;
  createdAt: string;
  deliveredAt?: string;
  consumedAt?: string;
  consumedByRunId?: string;
  consumedByAttemptNumber?: number;
  consumedByDispatchIdempotencyKey?: string;
  resultingSubmissionId?: string;
  reconciliationAttemptNumber?: number;
  reconciliationDispatchKey?: string;
  reconciliationRemoteRunId?: string;
  reconciliationEvidenceJson?: string;
  /** Durable typed routing target (P0-3): never falls through to generic ACP for mcp_origin. */
  targetKind?: ContinuationTargetKind;
  targetOriginId?: string;
  targetOriginGeneration?: number;
  sourceSubmissionId?: string;
  transferId?: string;
  claimGeneration: number;
  claimExpiresAt?: string;
  migrationConflictGroup?: string;
}

export interface CompleteConsumedContinuationInput {
  continuationId: string;
  expectedStatus: ContinuationStatus | readonly ContinuationStatus[];
  expectedClaimOwner?: string;
  expectedFeedbackId: string;
  expectedSessionId?: string;
  producerRunId?: string;
  producerAttemptNumber?: number;
  producerDispatchIdempotencyKey?: string;
  resultingSubmissionId: string;
  /** Claim owner to stamp when atomically transitioning from `pending` to `completed`. */
  claimOwnerIfPending?: string;
  /** Optional claim timestamp (e.g. submission.createdAt) to keep causal order `claimedAt <= sub.createdAt <= consumedAt` across ms boundaries. */
  claimedAtIfPending?: string;
  /** Optional consumption timestamp (e.g. submission.createdAt) to keep causal order `delivered <= consumed <= submission` across ms boundaries. */
  consumedAt?: string;
}

export type CompleteConsumedContinuationResult =
  | { ok: true; continuation: Continuation; alreadyCommitted: boolean }
  | {
      ok: false;
      code:
        | "not_found"
        | "session_mismatch"
        | "feedback_mismatch"
        | "status_mismatch"
        | "superseded"
        | "reconciliation_required"
        | "claim_owner_mismatch"
        | "submission_mismatch"
        | "producer_mismatch";
      reason: string;
      continuation?: Continuation;
    };

export interface MarkReconciliationRequiredInput {
  id: string;
  claimOwner?: string;
  targetRunId: string;
  reason: string;
  acceptedAttemptNumber?: number;
  acceptedDispatchKey?: string;
  remoteRunId?: string;
  acceptanceEvidence?: Record<string, unknown>;
  /**
   * When true, permits transitioning an unclaimed `pending` row (in addition to
   * `claimed` rows owned by `claimOwner`) after a dispatcher's claim expired
   * before a remote acceptance returned. NEVER bypasses `claimOwner` on a
   * `claimed` row.
   */
  allowPendingUnclaimed?: boolean;
  /** @deprecated Legacy alias; `claimed` rows always require `claimOwner`. */
  fromStatuses?: readonly ContinuationStatus[];
}

export interface ResolveReconciliationInput {
  id: string;
  targetRunId: string;
  /** O26-009: Mandatory, explicitly nullable reconciliation identity fences. */
  expectedAttemptNumber: number | null;
  expectedDispatchKey: string | null;
  expectedRemoteRunId: string | null;
  outcome: "dispatched" | "retry_safe";
}

export interface CreateContinuationInput {
  sessionId: string;
  reviewId: string;
  feedbackEventId: string;
  verdict: string;
  requiredActions?: string[];
  allowedNextActions?: string[];
  allowedNextActionsSource?: Exclude<AllowedNextActionsSource, "legacy_unspecified">;
  reviewedDiffHash?: string;
  feedbackSummary?: string;
  resumeInstructions?: string;
  submissionMessage?: string;
  targetKind?: ContinuationTargetKind;
  targetOriginId?: string;
  targetOriginGeneration?: number;
  sourceSubmissionId?: string;
  transferId?: string;
}

export interface ContinuationManager {
  create(input: CreateContinuationInput): Continuation;
  get(id: string): Continuation | undefined;
  getByFeedbackEventId(feedbackEventId: string): Continuation | undefined;
  listPending(sessionId?: string): Continuation[];
  listReconciliationRequired(): Continuation[];
  listForSession(sessionId: string): Continuation[];
  claim(owner: string, opts?: { id?: string; sessionId?: string; leaseMs?: number }): Continuation | null;
  release(owner: string, opts?: { id?: string; sessionId?: string; expectedClaimGeneration?: number }): void;
  reapExpiredClaims(leaseMs: number, owner?: string, hooks?: { onBeforeUpdate?: (row: Continuation) => void }): number;
  supersede(id: string, reason: string): boolean;
  supersedeForSession(sessionId: string, reason: string): number;
  markDelivered(input: {
    id: string;
    expectedStatus: "claimed";
    claimOwner: string;
    targetRunId: string;
  }): boolean;
  markReconciliationRequired(input: MarkReconciliationRequiredInput): boolean;
  resolveReconciliation(input: ResolveReconciliationInput): boolean;
  /** Fenced completion for a claimed non-actionable continuation (e.g. dispatcher defensive guard). */
  completeClaimedNonActionable(input: { id: string; claimOwner: string }): boolean;
  /** Fenced completion for the explicit `mark_continuation_consumed` MCP tool (non-actionable work only). */
  completeByTool(input: {
    id: string;
    expectedSessionId: string;
    expectedClaimOwner?: string;
  }): { ok: true; status: "consumed" | "already_consumed" } | { ok: false; code: "not_found" | "session_mismatch" | "invalid_status" | "claim_owner_mismatch" | "actionable_requires_resubmission"; reason: string };
  /** @deprecated Non-actionable compatibility only. Rejects actionable changes_requested continuations. */
  markCompleted(id: string): void;
  completeConsumedContinuation(input: CompleteConsumedContinuationInput): CompleteConsumedContinuationResult;
  runInTransaction<T>(fn: () => T): T;
  getPrompt(feedbackEventId: string): string | undefined;
  close(): void;
}

export const DEFAULT_CLAIM_LEASE_MS = 60_000;

export function createContinuationManager(
  stateDirOrHandle: string | DatabaseHandle,
): ContinuationManager {
  const database =
    typeof stateDirOrHandle === "string" ? openDatabase(stateDirOrHandle) : stateDirOrHandle;

  function create(input: CreateContinuationInput): Continuation {
    const now = new Date().toISOString();
    const id = `cont_${randomUUID()}`;
    const reviewEpoch = getNextEpoch(input.sessionId);

    const promptText = renderPrompt({
      sessionId: input.sessionId,
      reviewId: input.reviewId,
      feedbackEventId: input.feedbackEventId,
      verdict: input.verdict,
      requiredActions: input.requiredActions ?? [],
      allowedNextActions: input.allowedNextActions ?? [],
      allowedNextActionsSource: input.allowedNextActionsSource ?? "legacy_unspecified",
      feedbackSummary: input.feedbackSummary,
      resumeInstructions: input.resumeInstructions,
      submissionMessage: input.submissionMessage,
    });

    database.db
      .insert(continuations)
      .values({
        id,
        sessionId: input.sessionId,
        reviewId: input.reviewId,
        feedbackEventId: input.feedbackEventId,
        reviewEpoch,
        verdict: input.verdict,
        requiredActionsJson: JSON.stringify(input.requiredActions ?? []),
        allowedNextActionsJson: JSON.stringify(input.allowedNextActions ?? []),
        allowedNextActionsSource: input.allowedNextActionsSource ?? "legacy_unspecified",
        reviewedDiffHash: input.reviewedDiffHash ?? null,
        feedbackSummary: input.feedbackSummary ?? null,
        resumeInstructions: input.resumeInstructions ?? null,
        status: "pending",
        target: null,
        targetKind: input.targetKind ?? null,
        targetOriginId: input.targetOriginId ?? null,
        targetOriginGeneration: input.targetOriginGeneration ?? null,
        sourceSubmissionId: input.sourceSubmissionId ?? null,
        transferId: input.transferId ?? null,
        claimGeneration: 0,
        claimExpiresAt: null,
        promptText,
        createdAt: now,
      })
      .run();

    return {
      id,
      sessionId: input.sessionId,
      reviewId: input.reviewId,
      feedbackEventId: input.feedbackEventId,
      reviewEpoch,
      verdict: input.verdict,
      requiredActions: input.requiredActions ?? [],
      allowedNextActions: input.allowedNextActions ?? [],
      allowedNextActionsSource: input.allowedNextActionsSource ?? "legacy_unspecified",
      reviewedDiffHash: input.reviewedDiffHash,
      feedbackSummary: input.feedbackSummary,
      resumeInstructions: input.resumeInstructions,
      status: "pending",
      targetKind: input.targetKind,
      targetOriginId: input.targetOriginId,
      targetOriginGeneration: input.targetOriginGeneration,
      sourceSubmissionId: input.sourceSubmissionId,
      transferId: input.transferId,
      claimGeneration: 0,
      promptText,
      createdAt: now,
    };
  }

  function getNextEpoch(sessionId: string): number {
    const latest = database.db
      .select()
      .from(continuations)
      .where(eq(continuations.sessionId, sessionId))
      .orderBy(desc(continuations.reviewEpoch))
      .limit(1)
      .get();
    return latest ? (latest.reviewEpoch ?? 0) + 1 : 1;
  }

  function get(id: string): Continuation | undefined {
    const row = database.db.select().from(continuations).where(eq(continuations.id, id)).get();
    return row ? rowToContinuation(row) : undefined;
  }

  function getByFeedbackEventId(feedbackEventId: string): Continuation | undefined {
    const row = database.db
      .select()
      .from(continuations)
      .where(eq(continuations.feedbackEventId, feedbackEventId))
      .orderBy(desc(continuations.createdAt))
      .limit(1)
      .get();
    return row ? rowToContinuation(row) : undefined;
  }

  function listPending(sessionId?: string): Continuation[] {
    const query = database.db
      .select()
      .from(continuations)
      .where(
        sessionId
          ? and(eq(continuations.status, "pending"), eq(continuations.sessionId, sessionId), isNull(continuations.migrationConflictGroup))
          : and(eq(continuations.status, "pending"), isNull(continuations.migrationConflictGroup)),
      )
      .orderBy(asc(continuations.createdAt));
    return query.all().map(rowToContinuation);
  }

  function listReconciliationRequired(): Continuation[] {
    return database.db.select().from(continuations)
      .where(eq(continuations.status, "reconciliation_required"))
      .orderBy(asc(continuations.createdAt))
      .all()
      .map(rowToContinuation);
  }

  function claim(owner: string, opts?: { id?: string; sessionId?: string; leaseMs?: number }): Continuation | null {
    let candidate: ContinuationRow | undefined;
    if (opts?.id) {
      candidate = database.db.select().from(continuations).where(eq(continuations.id, opts.id)).get();
    } else if (opts?.sessionId) {
      candidate = database.db
        .select()
        .from(continuations)
        .where(and(eq(continuations.status, "pending"), eq(continuations.sessionId, opts.sessionId), isNull(continuations.migrationConflictGroup)))
        .orderBy(asc(continuations.createdAt))
        .limit(1)
        .get();
    } else {
      const candidates = database.db
        .select()
        .from(continuations)
        .where(and(eq(continuations.status, "pending"), isNull(continuations.migrationConflictGroup)))
        .orderBy(asc(continuations.createdAt))
        .limit(25)
        .all();
      candidate = candidates.find(
        (row) =>
          row.status === "pending"
          && !row.migrationConflictGroup
          && !isMigrationConflictBlocked(database, { sessionId: row.sessionId, continuationId: row.id })
          && evaluateAdmissionExecutionEligibility(database, row.sessionId).allowed,
      );
    }
    if (!candidate || candidate.status !== "pending") return null;
    // Corrective Review 95884e88 Item 2: Universal quarantine predicate —
    // never claim a continuation with a migration_conflict_group or belonging
    // to a session with unresolved migration conflicts.
    if (candidate.migrationConflictGroup) return null;
    if (isMigrationConflictBlocked(database, { sessionId: candidate.sessionId, continuationId: candidate.id })) {
      return null;
    }
    if (!evaluateAdmissionExecutionEligibility(database, candidate.sessionId).allowed) {
      return null;
    }

    const nowMs = Date.now();
    const claimedAt = new Date(nowMs).toISOString();
    const claimExpiresAt = opts?.leaseMs !== undefined
      ? new Date(nowMs + Math.max(1_000, opts.leaseMs)).toISOString()
      : null;
    const nextGen = (candidate.claimGeneration ?? 0) + 1;
    const updated = database.db
      .update(continuations)
      .set({
        status: "claimed",
        claimOwner: owner,
        claimedAt,
        claimGeneration: nextGen,
        claimExpiresAt,
      })
      .where(and(
        eq(continuations.id, candidate.id),
        eq(continuations.status, "pending"),
        eq(continuations.claimGeneration, candidate.claimGeneration ?? 0),
        isNull(continuations.migrationConflictGroup),
      ))
      .run();
    if (updated.changes === 0) return null;

    const claimed = database.db.select().from(continuations).where(eq(continuations.id, candidate.id)).get();
    return claimed ? rowToContinuation(claimed) : null;
  }

  function release(owner: string, opts?: { id?: string; sessionId?: string; expectedClaimGeneration?: number }): void {
    const predicates = [eq(continuations.status, "claimed"), eq(continuations.claimOwner, owner)];
    if (opts?.id) predicates.push(eq(continuations.id, opts.id));
    else if (opts?.sessionId) predicates.push(eq(continuations.sessionId, opts.sessionId));
    if (opts?.expectedClaimGeneration !== undefined) {
      predicates.push(eq(continuations.claimGeneration, opts.expectedClaimGeneration));
    }
    database.db
      .update(continuations)
      .set({ status: "pending", claimOwner: null, claimedAt: null, claimExpiresAt: null })
      .where(and(...predicates))
      .run();
  }

  function reapExpiredClaims(
    leaseMs: number,
    owner?: string,
    hooks?: { onBeforeUpdate?: (row: Continuation) => void },
  ): number {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cutoff = new Date(nowMs - leaseMs).toISOString();
    const expiryPredicate = or(
      lt(continuations.claimExpiresAt, nowIso),
      and(isNull(continuations.claimExpiresAt), lt(continuations.claimedAt, cutoff)),
    );
    // Corrective Review B: Make origin_return_inbox the sole authoritative MCP
    // editing clock; exclude `target_kind = 'mcp_origin'` from the generic 60s
    // dispatcher reap path so all MCP-origin expiry flows atomically through
    // `originReturnInbox.reapExpiredClaims()`.
    const nonMcpOrigin = or(isNull(continuations.targetKind), ne(continuations.targetKind, "mcp_origin"));
    const base = and(
      eq(continuations.status, "claimed"),
      isNull(continuations.migrationConflictGroup),
      nonMcpOrigin,
      expiryPredicate,
    );
    const where = owner ? and(base, eq(continuations.claimOwner, owner)) : base;
    const expired = database.db.select().from(continuations).where(where).all();
    if (expired.length === 0) return 0;
    let reaped = 0;
    for (const row of expired) {
      if (isMigrationConflictBlocked(database, { sessionId: row.sessionId, continuationId: row.id })) {
        continue;
      }
      hooks?.onBeforeUpdate?.(rowToContinuation(row));
      // P0-4: Fence every expiry reset with exact status, claim_generation,
      // claim_owner, and expiry timestamp so a stale scan can NEVER overwrite
      // a completed row or a newer claim.
      const predicates = [
        eq(continuations.id, row.id),
        eq(continuations.status, "claimed"),
        eq(continuations.claimGeneration, row.claimGeneration ?? 0),
        isNull(continuations.migrationConflictGroup),
      ];
      if (row.claimOwner !== null) {
        predicates.push(eq(continuations.claimOwner, row.claimOwner));
      } else {
        predicates.push(isNull(continuations.claimOwner));
      }
      if (row.claimExpiresAt !== null) {
        predicates.push(eq(continuations.claimExpiresAt, row.claimExpiresAt));
      } else if (row.claimedAt !== null) {
        predicates.push(and(isNull(continuations.claimExpiresAt), eq(continuations.claimedAt, row.claimedAt))!);
      }
      const updated = database.db
        .update(continuations)
        .set({ status: "pending", claimOwner: null, claimedAt: null, claimExpiresAt: null })
        .where(and(...predicates))
        .run();
      reaped += updated.changes;
    }
    return reaped;
  }

  function supersede(id: string, reason: string): boolean {
    // P0-4: Constrain supersede() strictly to eligible nonterminal states so
    // already-completed or already-superseded rows can never be rewritten.
    const updated = database.db
      .update(continuations)
      .set({
        status: "superseded",
        claimOwner: null,
        claimedAt: null,
        claimExpiresAt: null,
        feedbackSummary: reason,
        consumedAt: new Date().toISOString(),
      })
      .where(and(
        eq(continuations.id, id),
        inArray(continuations.status, ["pending", "claimed", "dispatched", "reconciliation_required"]),
      ))
      .run();
    return updated.changes > 0;
  }

  function supersedeForSession(sessionId: string, reason: string): number {
    const updated = database.db
      .update(continuations)
      .set({
        status: "superseded",
        claimOwner: null,
        claimedAt: null,
        feedbackSummary: reason,
        consumedAt: new Date().toISOString(),
      })
      .where(and(eq(continuations.sessionId, sessionId), eq(continuations.status, "pending")))
      .run();
    const claimed = database.db
      .update(continuations)
      .set({
        status: "superseded",
        claimOwner: null,
        claimedAt: null,
        feedbackSummary: reason,
        consumedAt: new Date().toISOString(),
      })
      .where(and(eq(continuations.sessionId, sessionId), eq(continuations.status, "claimed")))
      .run();
    return updated.changes + claimed.changes;
  }

  function listForSession(sessionId: string): Continuation[] {
    const rows = database.db
      .select()
      .from(continuations)
      .where(eq(continuations.sessionId, sessionId))
      .orderBy(asc(continuations.createdAt))
      .all();
    return rows.map(rowToContinuation);
  }

  function markDelivered(input: {
    id: string;
    expectedStatus: "claimed";
    claimOwner: string;
    targetRunId: string;
  }): boolean {
    const updated = database.db
      .update(continuations)
      .set({ status: "dispatched", target: input.targetRunId, deliveredAt: new Date().toISOString() })
      .where(and(
        eq(continuations.id, input.id),
        eq(continuations.status, input.expectedStatus),
        eq(continuations.claimOwner, input.claimOwner),
      ))
      .run();
    return updated.changes > 0;
  }

  function markReconciliationRequired(input: MarkReconciliationRequiredInput): boolean {
    const allowedStatuses: ContinuationStatus[] = input.fromStatuses?.length
      ? [...input.fromStatuses]
      : ["claimed"];
    const allowsClaimed = allowedStatuses.includes("claimed");
    const allowsPending = Boolean(input.allowPendingUnclaimed) || allowedStatuses.includes("pending");

    // O25-002: Never bypass claimOwner fencing on a `claimed` row. A delayed
    // dispatcher whose claim expired may only transition an unclaimed `pending`
    // row (claimOwner IS NULL), never a row claimed by another dispatcher.
    const branchPredicates = [];
    if (allowsClaimed) {
      if (!input.claimOwner) {
        // Without a claimOwner we refuse to overwrite any `claimed` row.
        if (!allowsPending) return false;
      } else {
        branchPredicates.push(and(
          eq(continuations.status, "claimed"),
          eq(continuations.claimOwner, input.claimOwner),
        ));
      }
    }
    if (allowsPending) {
      branchPredicates.push(and(
        eq(continuations.status, "pending"),
        isNull(continuations.claimOwner),
      ));
    }
    if (branchPredicates.length === 0) return false;

    const statusPredicate = branchPredicates.length === 1
      ? branchPredicates[0]!
      : or(...branchPredicates);
    const evidenceJson = input.acceptanceEvidence
      ? JSON.stringify(input.acceptanceEvidence).slice(0, 8_000)
      : null;
    const nowIso = new Date().toISOString();
    return database.sqlite.transaction((): boolean => {
      const updated = database.db.update(continuations)
        .set({
          status: "reconciliation_required",
          target: input.targetRunId,
          feedbackSummary: input.reason.slice(0, 2_000),
          claimOwner: null,
          claimedAt: null,
          reconciliationAttemptNumber: input.acceptedAttemptNumber ?? null,
          reconciliationDispatchKey: input.acceptedDispatchKey ?? null,
          reconciliationRemoteRunId: input.remoteRunId ?? null,
          reconciliationEvidenceJson: evidenceJson,
        })
        .where(and(eq(continuations.id, input.id), statusPredicate))
        .run();
      if (updated.changes <= 0) return false;
      const row = database.db.select().from(continuations).where(eq(continuations.id, input.id)).get();
      if (row) {
        let workspaceSessionId = row.sessionId;
        try {
          const wsRow = database.sqlite.prepare(
            "select workspace_session_id as workspaceSessionId from work_sessions where id = ? limit 1",
          ).get(row.sessionId) as { workspaceSessionId?: string | null } | undefined;
          if (wsRow?.workspaceSessionId) workspaceSessionId = wsRow.workspaceSessionId;
        } catch { /* fallback to sessionId on bare schemas */ }
        enqueueExternalWorkflowEvent(database.sqlite, {
          eventId: `cont_reconcile_${row.id}_${input.acceptedAttemptNumber ?? 0}_${input.acceptedDispatchKey ?? "none"}`,
          eventType: "continuation.reconciliation_required",
          classification: "exception",
          workSessionId: row.sessionId,
          workspaceSessionId,
          aggregateId: row.id,
          aggregateRevision: row.reviewEpoch ?? 0,
          occurredAt: nowIso,
          payload: {
            continuationId: row.id,
            runId: input.targetRunId,
            ...(input.acceptedAttemptNumber !== undefined && input.acceptedAttemptNumber !== null
              ? { attemptNumber: input.acceptedAttemptNumber }
              : {}),
            status: "reconciliation_required",
          },
        });
      }
      return true;
    })();
  }

  function resolveReconciliation(input: ResolveReconciliationInput): boolean {
    // O26-009: Always enforce all three reconciliation identity predicates
    // using explicit null-aware comparisons.
    const predicates = [
      eq(continuations.id, input.id),
      eq(continuations.status, "reconciliation_required"),
      eq(continuations.target, input.targetRunId),
      input.expectedAttemptNumber === null
        ? isNull(continuations.reconciliationAttemptNumber)
        : eq(continuations.reconciliationAttemptNumber, input.expectedAttemptNumber),
      input.expectedDispatchKey === null
        ? isNull(continuations.reconciliationDispatchKey)
        : eq(continuations.reconciliationDispatchKey, input.expectedDispatchKey),
      input.expectedRemoteRunId === null
        ? isNull(continuations.reconciliationRemoteRunId)
        : eq(continuations.reconciliationRemoteRunId, input.expectedRemoteRunId),
    ];
    const updated = database.db.update(continuations)
      .set(input.outcome === "dispatched"
        ? {
            status: "dispatched",
            target: input.targetRunId,
            deliveredAt: new Date().toISOString(),
            feedbackSummary: null,
            reconciliationAttemptNumber: null,
            reconciliationDispatchKey: null,
            reconciliationRemoteRunId: null,
            reconciliationEvidenceJson: null,
          }
        : {
            status: "pending",
            target: null,
            feedbackSummary: null,
            reconciliationAttemptNumber: null,
            reconciliationDispatchKey: null,
            reconciliationRemoteRunId: null,
            reconciliationEvidenceJson: null,
          })
      .where(and(...predicates))
      .run();
    return updated.changes > 0;
  }

  function completeClaimedNonActionable(input: { id: string; claimOwner: string }): boolean {
    const updated = database.db
      .update(continuations)
      .set({ status: "completed", consumedAt: new Date().toISOString() })
      .where(and(
        eq(continuations.id, input.id),
        eq(continuations.status, "claimed"),
        eq(continuations.claimOwner, input.claimOwner),
      ))
      .run();
    return updated.changes > 0;
  }

  function completeByTool(input: {
    id: string;
    expectedSessionId: string;
    expectedClaimOwner?: string;
  }): { ok: true; status: "consumed" | "already_consumed" } | { ok: false; code: "not_found" | "session_mismatch" | "invalid_status" | "claim_owner_mismatch" | "actionable_requires_resubmission"; reason: string } {
    const row = database.db
      .select()
      .from(continuations)
      .where(eq(continuations.id, input.id))
      .get();
    if (!row) {
      return { ok: false, code: "not_found", reason: `Continuation ${input.id} not found.` };
    }
    if (row.sessionId !== input.expectedSessionId) {
      return { ok: false, code: "session_mismatch", reason: `Continuation ${input.id} belongs to session ${row.sessionId}, not ${input.expectedSessionId}.` };
    }
    if (row.status === "superseded" || row.status === "reconciliation_required") {
      return { ok: false, code: "invalid_status", reason: `Continuation ${input.id} is ${row.status} and cannot be marked consumed.` };
    }
    if (row.status === "completed") {
      return { ok: true, status: "already_consumed" };
    }
    // P0-4: Actionable changes_requested continuations can NEVER be dismissed
    // by mark_continuation_consumed / completeByTool; they require a linked
    // replacement submission committed inside the review-workflow transaction.
    if (row.verdict === "changes_requested") {
      return {
        ok: false,
        code: "actionable_requires_resubmission",
        reason: `Continuation ${input.id} is an actionable changes_requested correction and cannot be marked consumed without a committed replacement submission.`,
      };
    }
    // Require exact expectedClaimOwner whenever the continuation is claimed.
    if (row.status === "claimed") {
      if (!input.expectedClaimOwner || !row.claimOwner || row.claimOwner !== input.expectedClaimOwner) {
        return {
          ok: false,
          code: "claim_owner_mismatch",
          reason: `Continuation ${input.id} is claimed by ${row.claimOwner ?? "(none)"}, not ${input.expectedClaimOwner ?? "(none)"}.`,
        };
      }
    }
    const predicates = [
      eq(continuations.id, input.id),
      eq(continuations.sessionId, input.expectedSessionId),
      eq(continuations.status, row.status),
      eq(continuations.claimGeneration, row.claimGeneration ?? 0),
    ];
    if (row.status === "claimed" && row.claimOwner) {
      predicates.push(eq(continuations.claimOwner, row.claimOwner));
    }
    const updated = database.db
      .update(continuations)
      .set({ status: "completed", consumedAt: new Date().toISOString() })
      .where(and(...predicates))
      .run();
    if (updated.changes === 0) {
      const reloaded = database.db.select().from(continuations).where(eq(continuations.id, input.id)).get();
      if (reloaded?.status === "completed") return { ok: true, status: "already_consumed" };
      return { ok: false, code: "invalid_status", reason: `Continuation ${input.id} changed concurrently (now ${reloaded?.status ?? "missing"}).` };
    }
    return { ok: true, status: "consumed" };
  }

  function markCompleted(id: string): void {
    const row = database.db.select().from(continuations).where(eq(continuations.id, id)).get();
    if (!row) return;
    if (row.verdict === "changes_requested") {
      throw new Error(
        `Continuation "${id}" is an actionable changes_requested correction and cannot be completed via markCompleted(); commit a linked replacement submission via completeConsumedContinuation().`,
      );
    }
    database.db
      .update(continuations)
      .set({ status: "completed", consumedAt: new Date().toISOString() })
      .where(and(
        eq(continuations.id, id),
        inArray(continuations.status, ["pending", "claimed", "dispatched"]),
      ))
      .run();
  }

  function runInTransaction<T>(fn: () => T): T {
    return database.sqlite.transaction(fn)();
  }

  function completeConsumedContinuation(
    input: CompleteConsumedContinuationInput,
  ): CompleteConsumedContinuationResult {
    const row = database.db
      .select()
      .from(continuations)
      .where(eq(continuations.id, input.continuationId))
      .get();
    if (!row) {
      return {
        ok: false,
        code: "not_found",
        reason: `Continuation "${input.continuationId}" not found.`,
      };
    }
    const existing = rowToContinuation(row);
    if (input.expectedSessionId && existing.sessionId !== input.expectedSessionId) {
      return {
        ok: false,
        code: "session_mismatch",
        reason: `Continuation "${existing.id}" belongs to session "${existing.sessionId}", not "${input.expectedSessionId}".`,
        continuation: existing,
      };
    }
    if (existing.reviewId !== input.expectedFeedbackId) {
      return {
        ok: false,
        code: "feedback_mismatch",
        reason: `Continuation "${existing.id}" is bound to feedback "${existing.reviewId}", not "${input.expectedFeedbackId}".`,
        continuation: existing,
      };
    }
    if (existing.status === "completed") {
      const sameSubmission = Boolean(
        existing.resultingSubmissionId
        && existing.resultingSubmissionId === input.resultingSubmissionId,
      );
      const sameRun = !input.producerRunId || existing.consumedByRunId === input.producerRunId;
      const sameAttempt = input.producerAttemptNumber === undefined || existing.consumedByAttemptNumber === input.producerAttemptNumber;
      const sameDispatch = !input.producerDispatchIdempotencyKey || existing.consumedByDispatchIdempotencyKey === input.producerDispatchIdempotencyKey;
      if (sameSubmission && sameRun && sameAttempt && sameDispatch) {
        return { ok: true, continuation: existing, alreadyCommitted: true };
      }
      return {
        ok: false,
        code: "submission_mismatch",
        reason: `Continuation "${existing.id}" was already completed for submission "${existing.resultingSubmissionId ?? "(none)"}" and cannot be overwritten by submission "${input.resultingSubmissionId}".`,
        continuation: existing,
      };
    }
    if (existing.status === "superseded") {
      return {
        ok: false,
        code: "superseded",
        reason: `Continuation "${existing.id}" has been superseded and cannot be completed.`,
        continuation: existing,
      };
    }
    if (existing.status === "reconciliation_required") {
      return {
        ok: false,
        code: "reconciliation_required",
        reason: `Continuation "${existing.id}" requires reconciliation and cannot be completed directly.`,
        continuation: existing,
      };
    }
    const allowedStatuses: readonly ContinuationStatus[] = Array.isArray(input.expectedStatus)
      ? input.expectedStatus
      : [input.expectedStatus as ContinuationStatus];
    if (!allowedStatuses.includes(existing.status)) {
      return {
        ok: false,
        code: "status_mismatch",
        reason: `Continuation "${existing.id}" is in status "${existing.status}", expected ${allowedStatuses.join("|")}.`,
        continuation: existing,
      };
    }
    if (existing.status === "claimed") {
      if (!input.expectedClaimOwner || existing.claimOwner !== input.expectedClaimOwner) {
        return {
          ok: false,
          code: "claim_owner_mismatch",
          reason: `Continuation "${existing.id}" is claimed by "${existing.claimOwner ?? "(none)"}", not "${input.expectedClaimOwner ?? "(none)"}".`,
          continuation: existing,
        };
      }
    } else if (existing.status === "dispatched") {
      if (existing.target && input.producerRunId && existing.target !== input.producerRunId) {
        return {
          ok: false,
          code: "producer_mismatch",
          reason: `Continuation "${existing.id}" was dispatched to run "${existing.target}", not "${input.producerRunId}".`,
          continuation: existing,
        };
      }
    }

    const now = input.consumedAt ?? new Date().toISOString();
    const predicates = [
      eq(continuations.id, input.continuationId),
      eq(continuations.status, existing.status),
      eq(continuations.reviewId, input.expectedFeedbackId),
    ];
    if (existing.status === "claimed") {
      predicates.push(eq(continuations.claimOwner, input.expectedClaimOwner!));
    }
    const updated = database.db
      .update(continuations)
      .set({
        status: "completed",
        consumedAt: now,
        claimedAt: existing.claimedAt ?? (existing.status === "pending" ? (input.claimedAtIfPending ?? now) : null),
        claimOwner: existing.status === "pending"
          ? (input.claimOwnerIfPending ?? input.expectedClaimOwner ?? null)
          : (existing.claimOwner ?? null),
        consumedByRunId: input.producerRunId ?? null,
        consumedByAttemptNumber: input.producerAttemptNumber ?? null,
        consumedByDispatchIdempotencyKey: input.producerDispatchIdempotencyKey ?? null,
        resultingSubmissionId: input.resultingSubmissionId,
      })
      .where(and(...predicates))
      .run();

    if (updated.changes !== 1) {
      const reread = get(input.continuationId);
      if (
        reread?.status === "completed"
        && reread.resultingSubmissionId === input.resultingSubmissionId
        && (!input.producerRunId || reread.consumedByRunId === input.producerRunId)
        && (input.producerAttemptNumber === undefined || reread.consumedByAttemptNumber === input.producerAttemptNumber)
        && (!input.producerDispatchIdempotencyKey || reread.consumedByDispatchIdempotencyKey === input.producerDispatchIdempotencyKey)
      ) {
        return { ok: true, continuation: reread, alreadyCommitted: true };
      }
      return {
        ok: false,
        code: "status_mismatch",
        reason: `Continuation "${input.continuationId}" changed concurrently before completion CAS could commit.`,
        continuation: reread,
      };
    }

    return {
      ok: true,
      continuation: get(input.continuationId)!,
      alreadyCommitted: false,
    };
  }

  function getPrompt(feedbackEventId: string): string | undefined {
    const row = database.db
      .select()
      .from(continuations)
      .where(eq(continuations.feedbackEventId, feedbackEventId))
      .orderBy(desc(continuations.createdAt))
      .limit(1)
      .get();
    return row ? row.promptText : undefined;
  }

  // P1 #11: DB owned by server
  function close(): void { }

  return {
    create,
    get,
    getByFeedbackEventId,
    listPending,
    listReconciliationRequired,
    listForSession,
    claim,
    release,
    reapExpiredClaims,
    supersede,
    supersedeForSession,
    markDelivered,
    markReconciliationRequired,
    resolveReconciliation,
    completeClaimedNonActionable,
    completeByTool,
    markCompleted,
    completeConsumedContinuation,
    runInTransaction,
    getPrompt,
    close,
  };
}

function rowToContinuation(row: ContinuationRow): Continuation {
  return {
    id: row.id,
    sessionId: row.sessionId,
    reviewId: row.reviewId,
    feedbackEventId: row.feedbackEventId,
    reviewEpoch: row.reviewEpoch ?? 1,
    verdict: row.verdict,
    requiredActions: JSON.parse(row.requiredActionsJson) as string[],
    allowedNextActions: JSON.parse(row.allowedNextActionsJson) as string[],
    allowedNextActionsSource: row.allowedNextActionsSource as AllowedNextActionsSource,
    reviewedDiffHash: row.reviewedDiffHash ?? undefined,
    feedbackSummary: row.feedbackSummary ?? undefined,
    resumeInstructions: row.resumeInstructions ?? undefined,
    status: row.status as ContinuationStatus,
    target: row.target ?? undefined,
    claimOwner: row.claimOwner ?? undefined,
    claimedAt: row.claimedAt ?? undefined,
    promptText: row.promptText,
    createdAt: row.createdAt,
    deliveredAt: row.deliveredAt ?? undefined,
    consumedAt: row.consumedAt ?? undefined,
    consumedByRunId: row.consumedByRunId ?? undefined,
    consumedByAttemptNumber: row.consumedByAttemptNumber ?? undefined,
    consumedByDispatchIdempotencyKey: row.consumedByDispatchIdempotencyKey ?? undefined,
    resultingSubmissionId: row.resultingSubmissionId ?? undefined,
    reconciliationAttemptNumber: row.reconciliationAttemptNumber ?? undefined,
    reconciliationDispatchKey: row.reconciliationDispatchKey ?? undefined,
    reconciliationRemoteRunId: row.reconciliationRemoteRunId ?? undefined,
    reconciliationEvidenceJson: row.reconciliationEvidenceJson ?? undefined,
    targetKind: (row.targetKind as ContinuationTargetKind | null | undefined) ?? undefined,
    targetOriginId: row.targetOriginId ?? undefined,
    targetOriginGeneration: row.targetOriginGeneration ?? undefined,
    sourceSubmissionId: row.sourceSubmissionId ?? undefined,
    transferId: row.transferId ?? undefined,
    claimGeneration: row.claimGeneration ?? 0,
    claimExpiresAt: row.claimExpiresAt ?? undefined,
    migrationConflictGroup: row.migrationConflictGroup ?? undefined,
  };
}

function renderPrompt(input: {
  sessionId: string;
  reviewId: string;
  feedbackEventId: string;
  verdict: string;
  requiredActions: string[];
  allowedNextActions: string[];
  allowedNextActionsSource: AllowedNextActionsSource;
  feedbackSummary?: string;
  resumeInstructions?: string;
  submissionMessage?: string;
}): string {
  const lines: string[] = [];

  lines.push(`Review feedback has arrived for Kontrol work session ${input.sessionId}.`);
  lines.push("");
  lines.push(`Review ID: ${input.reviewId}`);
  lines.push(`Feedback event: ${input.feedbackEventId}`);
  lines.push(`Verdict: ${input.verdict}`);
  lines.push("");

  if (input.feedbackSummary?.trim()) {
    lines.push("Reviewer comments:");
    lines.push(input.feedbackSummary.trim());
    lines.push("");
  }

  if (input.requiredActions.length > 0) {
    lines.push("Required actions:");
    input.requiredActions.forEach((action, i) => {
      lines.push(`${i + 1}. ${action}`);
    });
    lines.push("");
  }

  if (input.allowedNextActions.length > 0) {
    lines.push("Allowed next actions:");
    input.allowedNextActions.forEach((action) => {
      lines.push(`- ${action}`);
    });
    lines.push("");
  } else if (input.allowedNextActionsSource === "reviewer_explicit") {
    lines.push("Allowed next actions: none (the reviewer explicitly granted no worker actions).");
    lines.push("Request reviewer clarification; do not infer permission from the required actions.");
    lines.push("");
  } else if (input.allowedNextActionsSource === "legacy_unspecified") {
    lines.push("Allowed next action provenance is unavailable for this legacy continuation.");
    lines.push("");
  }

  lines.push("Use Kontrol MCP:");
  lines.push(`- get_work_session(sessionId="${input.sessionId}")`);
  lines.push(`- get_review_submission(sessionId="${input.sessionId}")`);
  lines.push("- continue from the persisted session state.");
  lines.push("");

  if (input.resumeInstructions) {
    lines.push(input.resumeInstructions);
    lines.push("");
  }

  lines.push("Do not restart from scratch. Continue this session and address the review feedback.");
  lines.push("");
  lines.push("You MUST:");
  lines.push("- Remain in the existing workspace.");
  lines.push("- Preserve unrelated user changes.");
  lines.push("- Address each required action.");
  lines.push("- Submit a new review revision when done.");
  lines.push("- Call submit_for_review, then await_review_feedback waiting for A-okay.");

  return lines.join("\n");
}
