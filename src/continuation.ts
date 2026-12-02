import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, lt } from "drizzle-orm";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import { continuations, type ContinuationRow } from "./db/schema.js";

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
  /** Explicit status set allowed when transitioning after a lost claim / failed CAS. */
  fromStatuses?: readonly ContinuationStatus[];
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
}

export interface ContinuationManager {
  create(input: CreateContinuationInput): Continuation;
  get(id: string): Continuation | undefined;
  getByFeedbackEventId(feedbackEventId: string): Continuation | undefined;
  listPending(sessionId?: string): Continuation[];
  listReconciliationRequired(): Continuation[];
  listForSession(sessionId: string): Continuation[];
  claim(owner: string, opts?: { id?: string; sessionId?: string }): Continuation | null;
  release(owner: string, opts?: { id?: string; sessionId?: string }): void;
  reapExpiredClaims(leaseMs: number, owner?: string): number;
  supersede(id: string, reason: string): boolean;
  supersedeForSession(sessionId: string, reason: string): number;
  markDelivered(input: {
    id: string;
    expectedStatus: "claimed";
    claimOwner: string;
    targetRunId: string;
  }): boolean;
  markReconciliationRequired(input: MarkReconciliationRequiredInput): boolean;
  resolveReconciliation(input: { id: string; targetRunId: string; outcome: "dispatched" | "retry_safe" }): boolean;
  markDispatched(id: string): void;
  markCompleted(id: string): void;
  completeConsumedContinuation(input: CompleteConsumedContinuationInput): CompleteConsumedContinuationResult;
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
          ? and(eq(continuations.status, "pending"), eq(continuations.sessionId, sessionId))
          : eq(continuations.status, "pending"),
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

  function claim(owner: string, opts?: { id?: string; sessionId?: string }): Continuation | null {
    let candidate: ContinuationRow | undefined;
    if (opts?.id) {
      candidate = database.db.select().from(continuations).where(eq(continuations.id, opts.id)).get();
    } else if (opts?.sessionId) {
      candidate = database.db
        .select()
        .from(continuations)
        .where(and(eq(continuations.status, "pending"), eq(continuations.sessionId, opts.sessionId)))
        .orderBy(asc(continuations.createdAt))
        .limit(1)
        .get();
    } else {
      candidate = database.db
        .select()
        .from(continuations)
        .where(eq(continuations.status, "pending"))
        .orderBy(asc(continuations.createdAt))
        .limit(1)
        .get();
    }
    if (!candidate || candidate.status !== "pending") return null;

    const updated = database.db
      .update(continuations)
      .set({ status: "claimed", claimOwner: owner, claimedAt: new Date().toISOString() })
      .where(and(eq(continuations.id, candidate.id), eq(continuations.status, "pending")))
      .run();
    if (updated.changes === 0) return null;

    const claimed = database.db.select().from(continuations).where(eq(continuations.id, candidate.id)).get();
    return claimed ? rowToContinuation(claimed) : null;
  }

  function release(owner: string, opts?: { id?: string; sessionId?: string }): void {
    let where;
    if (opts?.id) {
      where = and(eq(continuations.status, "claimed"), eq(continuations.id, opts.id), eq(continuations.claimOwner, owner));
    } else if (opts?.sessionId) {
      where = and(eq(continuations.status, "claimed"), eq(continuations.sessionId, opts.sessionId), eq(continuations.claimOwner, owner));
    } else {
      where = and(eq(continuations.status, "claimed"), eq(continuations.claimOwner, owner));
    }
    database.db
      .update(continuations)
      .set({ status: "pending", claimOwner: null, claimedAt: null })
      .where(where)
      .run();
  }

  function reapExpiredClaims(leaseMs: number, owner?: string): number {
    const cutoff = new Date(Date.now() - leaseMs).toISOString();
    const base = and(eq(continuations.status, "claimed"), lt(continuations.claimedAt, cutoff));
    const where = owner ? and(base, eq(continuations.claimOwner, owner)) : base;
    const expired = database.db.select().from(continuations).where(where).all();
    if (expired.length === 0) return 0;
    for (const row of expired) {
      database.db
        .update(continuations)
        .set({ status: "pending", claimOwner: null, claimedAt: null })
        .where(eq(continuations.id, row.id))
        .run();
    }
    return expired.length;
  }

  function supersede(id: string, reason: string): boolean {
    const updated = database.db
      .update(continuations)
      .set({
        status: "superseded",
        claimOwner: null,
        claimedAt: null,
        feedbackSummary: reason,
        consumedAt: new Date().toISOString(),
      })
      .where(eq(continuations.id, id))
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
    const predicates = [
      eq(continuations.id, input.id),
      allowedStatuses.length === 1
        ? eq(continuations.status, allowedStatuses[0]!)
        : inArray(continuations.status, allowedStatuses),
    ];
    if (input.claimOwner !== undefined && !input.fromStatuses?.length) {
      predicates.push(eq(continuations.claimOwner, input.claimOwner));
    }
    const evidenceJson = input.acceptanceEvidence
      ? JSON.stringify(input.acceptanceEvidence).slice(0, 8_000)
      : null;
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
      .where(and(...predicates))
      .run();
    return updated.changes > 0;
  }

  function resolveReconciliation(input: { id: string; targetRunId: string; outcome: "dispatched" | "retry_safe" }): boolean {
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
      .where(and(
        eq(continuations.id, input.id),
        eq(continuations.status, "reconciliation_required"),
        eq(continuations.target, input.targetRunId),
      ))
      .run();
    return updated.changes > 0;
  }

  function markDispatched(id: string): void {
    database.db
      .update(continuations)
      .set({ status: "dispatched" })
      .where(eq(continuations.id, id))
      .run();
  }

  function markCompleted(id: string): void {
    database.db
      .update(continuations)
      .set({ status: "completed", consumedAt: new Date().toISOString() })
      .where(eq(continuations.id, id))
      .run();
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

    const now = new Date().toISOString();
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
    markDispatched,
    markCompleted,
    completeConsumedContinuation,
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
