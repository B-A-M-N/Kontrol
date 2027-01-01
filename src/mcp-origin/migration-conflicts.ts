/**
 * Shared fail-closed migration-conflict quarantine guard and owner-only
 * reconciliation service (Corrective Review 95884e88, Item 2).
 *
 * Security invariants:
 * - NEVER silently return `false` on arbitrary SQLite errors. Missing
 *   `continuation_migration_conflicts` is tolerated ONLY on pre-v165 databases;
 *   on v165+ schemas or on any storage/IO/lock error, fail closed by throwing.
 * - NEVER infer a conflict winner from status or timestamps.
 * - NEVER delete historical continuation rows during migration or reconciliation.
 */
import { createHash } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import { shouldTolerateMissingTable } from "../db/schema-state.js";

export interface MigrationConflictRowView {
  id: string;
  reviewId: string;
  continuationId: string;
  sessionId: string;
  originalStatus: string;
  resultingSubmissionId?: string;
  hasOutboxRef: boolean;
  hasDispatchAttemptRef: boolean;
  conflictReason: string;
  disposition: string;
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  dispositionReason?: string;
  evidenceRefs?: string[];
}

export interface MigrationConflictGroupView {
  workSessionId: string;
  reviewId: string;
  groupFingerprint: string;
  unresolvedCount: number;
  rows: MigrationConflictRowView[];
}

export type MigrationConflictDisposition =
  | "keep_one"
  | "linked_replacement_verified"
  | "authorized_closure";

/**
 * Shared fail-closed check for unresolved duplicate-continuation migration conflicts.
 * Tolerates a missing `continuation_migration_conflicts` table ONLY when the
 * schema ledger positively confirms a supported legacy schema (< 165).
 * Throws on any storage error, corrupt/missing ledger, or v165+ schema.
 */
export function isMigrationConflictBlocked(
  db: DatabaseHandle,
  filter: { sessionId?: string; reviewId?: string; continuationId?: string },
): boolean {
  const clauses: string[] = ["disposition = 'pending_owner_reconciliation'"];
  const params: unknown[] = [];
  if (filter.sessionId) {
    clauses.push("session_id = ?");
    params.push(filter.sessionId);
  }
  if (filter.reviewId) {
    clauses.push("review_id = ?");
    params.push(filter.reviewId);
  }
  if (filter.continuationId) {
    clauses.push("continuation_id = ?");
    params.push(filter.continuationId);
  }
  try {
    const row = db.sqlite.prepare(
      `select 1 from continuation_migration_conflicts where ${clauses.join(" and ")} limit 1`,
    ).get(...params);
    return Boolean(row);
  } catch (err) {
    if (shouldTolerateMissingTable(db, err, "continuation_migration_conflicts", 165)) {
      return false;
    }
    throw err;
  }
}

export function computeConflictGroupFingerprint(rows: ReadonlyArray<{
  id: string;
  continuationId: string;
  originalStatus: string;
  disposition: string;
  hasOutboxRef: boolean;
  hasDispatchAttemptRef: boolean;
}>): string {
  const canonical = [...rows]
    .sort((a, b) => a.continuationId.localeCompare(b.continuationId) || a.id.localeCompare(b.id))
    .map((r) => `${r.id}|${r.continuationId}|${r.originalStatus}|${r.disposition}|${r.hasOutboxRef ? 1 : 0}|${r.hasDispatchAttemptRef ? 1 : 0}`)
    .join("\n");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

export function listMigrationConflictGroups(
  db: DatabaseHandle,
  filter?: { workSessionId?: string; reviewId?: string; includeResolved?: boolean },
): MigrationConflictGroupView[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (!filter?.includeResolved) {
    clauses.push("disposition = 'pending_owner_reconciliation'");
  }
  if (filter?.workSessionId) {
    clauses.push("session_id = ?");
    params.push(filter.workSessionId);
  }
  if (filter?.reviewId) {
    clauses.push("review_id = ?");
    params.push(filter.reviewId);
  }
  const whereSql = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
  const rawRows = db.sqlite.prepare(`
    select id, review_id as reviewId, continuation_id as continuationId,
           session_id as sessionId, original_status as originalStatus,
           resulting_submission_id as resultingSubmissionId,
           has_outbox_ref as hasOutboxRef, has_dispatch_attempt_ref as hasDispatchAttemptRef,
           conflict_reason as conflictReason, disposition,
           created_at as createdAt, resolved_at as resolvedAt, resolved_by as resolvedBy,
           disposition_reason as dispositionReason, evidence_refs_json as evidenceRefsJson
      from continuation_migration_conflicts
      ${whereSql}
     order by session_id asc, review_id asc, continuation_id asc
  `).all(...params) as Array<Record<string, unknown>>;

  const grouped = new Map<string, MigrationConflictRowView[]>();
  for (const r of rawRows) {
    const view: MigrationConflictRowView = {
      id: String(r.id),
      reviewId: String(r.reviewId),
      continuationId: String(r.continuationId),
      sessionId: String(r.sessionId),
      originalStatus: String(r.originalStatus),
      ...(r.resultingSubmissionId ? { resultingSubmissionId: String(r.resultingSubmissionId) } : {}),
      hasOutboxRef: Number(r.hasOutboxRef ?? 0) === 1,
      hasDispatchAttemptRef: Number(r.hasDispatchAttemptRef ?? 0) === 1,
      conflictReason: String(r.conflictReason ?? ""),
      disposition: String(r.disposition ?? "pending_owner_reconciliation"),
      createdAt: String(r.createdAt ?? ""),
      ...(r.resolvedAt ? { resolvedAt: String(r.resolvedAt) } : {}),
      ...(r.resolvedBy ? { resolvedBy: String(r.resolvedBy) } : {}),
      ...(r.dispositionReason ? { dispositionReason: String(r.dispositionReason) } : {}),
      ...(r.evidenceRefsJson ? {
        evidenceRefs: (() => {
          try {
            const parsed = JSON.parse(String(r.evidenceRefsJson));
            return Array.isArray(parsed) ? parsed.map(String) : undefined;
          } catch {
            return undefined;
          }
        })(),
      } : {}),
    };
    const key = `${view.sessionId}::${view.reviewId}`;
    const list = grouped.get(key) ?? [];
    list.push(view);
    grouped.set(key, list);
  }

  const results: MigrationConflictGroupView[] = [];
  for (const rows of grouped.values()) {
    const first = rows[0]!;
    const unresolvedRows = rows.filter((r) => r.disposition === "pending_owner_reconciliation");
    results.push({
      workSessionId: first.sessionId,
      reviewId: first.reviewId,
      groupFingerprint: computeConflictGroupFingerprint(unresolvedRows.length > 0 ? unresolvedRows : rows),
      unresolvedCount: unresolvedRows.length,
      rows,
    });
  }
  return results;
}

export interface ReconcileMigrationConflictInput {
  workSessionId: string;
  reviewId: string;
  expectedGroupFingerprint: string;
  disposition: MigrationConflictDisposition;
  winnerContinuationId?: string;
  verifiedSubmissionId?: string;
  evidenceRefs: string[];
  reason: string;
  actorPrincipalId: string;
}

export type ReconcileMigrationConflictResult =
  | {
      ok: true;
      workSessionId: string;
      reviewId: string;
      disposition: MigrationConflictDisposition;
      preservedContinuationIds: string[];
      winnerContinuationId?: string;
      settledContinuationIds: string[];
      restoredDeliveryId?: string;
      restoredOutboxCount: number;
      settledOutboxCount: number;
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

/**
 * Owner-only atomic disposition for one duplicate-continuation migration conflict group.
 * Preserves EVERY historical continuation row (zero DELETEs), enforces expected
 * group fingerprint, settles losing obligations, and restores ONLY the verified
 * actionable continuation/delivery when `disposition === 'keep_one'`.
 */
export function reconcileMigrationConflictGroup(
  db: DatabaseHandle,
  input: ReconcileMigrationConflictInput,
): ReconcileMigrationConflictResult {
  const tx = db.sqlite.transaction(() => {
    const nowIso = new Date().toISOString();
    const groups = listMigrationConflictGroups(db, {
      workSessionId: input.workSessionId,
      reviewId: input.reviewId,
      includeResolved: false,
    });
    const group = groups[0];
    if (!group || group.rows.length === 0) {
      return {
        ok: false as const,
        code: "conflict_group_not_found",
        message: `No unresolved migration conflict group found for session ${input.workSessionId}, review_id "${input.reviewId}".`,
      };
    }
    if (group.groupFingerprint !== input.expectedGroupFingerprint) {
      return {
        ok: false as const,
        code: "conflict_group_fingerprint_mismatch",
        message: `Expected conflict group fingerprint ${input.expectedGroupFingerprint}, current is ${group.groupFingerprint}. Re-inspect before reconciling.`,
      };
    }

    const preservedContinuationIds = group.rows.map((r) => r.continuationId);
    const settledContinuationIds: string[] = [];
    let restoredDeliveryId: string | undefined;
    let restoredOutboxCount = 0;
    let settledOutboxCount = 0;

    if (input.disposition === "keep_one") {
      if (!input.winnerContinuationId || !preservedContinuationIds.includes(input.winnerContinuationId)) {
        return {
          ok: false as const,
          code: "invalid_winner_continuation",
          message: `winnerContinuationId must be one of the preserved continuations in this conflict group (${preservedContinuationIds.join(", ")}).`,
        };
      }
      const winnerRow = db.sqlite.prepare(
        "select id, status, target_kind as targetKind, target_origin_id as targetOriginId, target_origin_generation as targetOriginGeneration, review_epoch as reviewEpoch, verdict, allowed_next_actions_json as allowedJson, required_actions_json as requiredJson, reviewed_diff_hash as reviewedDiffHash, feedback_summary as feedbackSummary, source_submission_id as sourceSubmissionId, transfer_id as transferId from continuations where id = ?",
      ).get(input.winnerContinuationId) as Record<string, unknown> | undefined;
      if (!winnerRow) {
        return {
          ok: false as const,
          code: "winner_continuation_missing",
          message: `Winner continuation ${input.winnerContinuationId} was not found.`,
        };
      }
      const winnerStatus = String(winnerRow.status ?? "");
      if (
        winnerStatus === "superseded"
        || winnerStatus === "completed"
        || winnerStatus === "dispatched"
        || winnerStatus === "reconciliation_required"
      ) {
        return {
          ok: false as const,
          code: "winner_continuation_not_actionable",
          message: `Winner continuation ${input.winnerContinuationId} is ${winnerStatus} and cannot be promoted as a claimable winner; use linked_replacement_verified or authorized_closure instead.`,
        };
      }
      // Verify no OTHER clean continuation already owns this review_id.
      const existingClean = db.sqlite.prepare(
        "select id from continuations where review_id = ? and migration_conflict_group is null and id != ? limit 1",
      ).get(input.reviewId, input.winnerContinuationId) as { id: string } | undefined;
      if (existingClean) {
        return {
          ok: false as const,
          code: "clean_continuation_already_exists",
          message: `Clean continuation ${existingClean.id} already exists for review_id "${input.reviewId}".`,
        };
      }

      // 1. Settle losing continuations (preserving rows & conflict_group audit tag so partial unique index stays clean!).
      for (const cid of preservedContinuationIds) {
        if (cid === input.winnerContinuationId) continue;
        db.sqlite.prepare(`
          update continuations
             set status = case when status in ('pending', 'claimed', 'dispatched', 'reconciliation_required') then 'superseded' else status end,
                 claim_owner = null,
                 claimed_at = null,
                 claim_expires_at = null
           where id = ?
        `).run(cid);
        db.sqlite.prepare(`
          update origin_return_inbox
             set status = 'superseded', claimed_by_origin_id = null, claim_expires_at = null, updated_at = ?
           where continuation_id = ? and status in ('available', 'claimed', 'acknowledged', 'quarantined')
        `).run(nowIso, cid);
        const settledOut = db.sqlite.prepare(`
          update dispatch_outbox
             set status = 'completed', completed_at = ?, claimed_by = null, claim_expires_at = null, claim_token = null, last_error = ?
           where event_type = 'continuation.ready' and aggregate_id = ? and status in ('pending', 'claimed', 'suspended')
        `).run(nowIso, `Superseded by owner migration conflict disposition (${input.winnerContinuationId})`, cid);
        settledOutboxCount += settledOut.changes;
        settledContinuationIds.push(cid);
      }

      // 2. Promote winner: clear migration_conflict_group so partial unique index binds it cleanly,
      //    reset stale claim/quarantine, and restore ONLY its valid delivery/outbox.
      db.sqlite.prepare(`
        update continuations
           set migration_conflict_group = null,
               status = case when status = 'claimed' then 'pending' else status end,
               claim_owner = case when status = 'claimed' then null else claim_owner end,
               claimed_at = case when status = 'claimed' then null else claimed_at end,
               claim_expires_at = case when status = 'claimed' then null else claim_expires_at end
         where id = ?
      `).run(input.winnerContinuationId);

      // Supersede winner's quarantined placeholder inbox row so a clean delivery can be materialized.
      db.sqlite.prepare(`
        update origin_return_inbox
           set status = 'superseded', updated_at = ?
         where continuation_id = ? and status = 'quarantined'
      `).run(nowIso, input.winnerContinuationId);

      const targetKind = String(winnerRow.targetKind ?? "legacy_unknown");
      if (targetKind === "mcp_origin") {
        const wsRow = db.sqlite.prepare(
          "select workspace_session_id as wsId, active_origin_id as activeOriginId, active_origin_generation as activeOriginGen, author_origin_id as authorOriginId from work_sessions where id = ?",
        ).get(input.workSessionId) as { wsId: string; activeOriginId?: string | null; activeOriginGen?: number | null; authorOriginId?: string | null } | undefined;
        const destOriginId = (winnerRow.targetOriginId ? String(winnerRow.targetOriginId) : null)
          ?? wsRow?.activeOriginId
          ?? wsRow?.authorOriginId;
        const destGen = Number(winnerRow.targetOriginGeneration ?? wsRow?.activeOriginGen ?? 1);
        if (destOriginId && wsRow) {
          const existingActive = db.sqlite.prepare(
            "select id from origin_return_inbox where continuation_id = ? and destination_origin_id = ? and destination_generation = ? limit 1",
          ).get(input.winnerContinuationId, destOriginId, destGen) as { id: string } | undefined;
          if (existingActive) {
            db.sqlite.prepare(
              "update origin_return_inbox set status = 'available', claimed_by_origin_id = null, claim_expires_at = null, updated_at = ? where id = ?",
            ).run(nowIso, existingActive.id);
            restoredDeliveryId = existingActive.id;
          } else {
            const newDlvId = `odlv_rec_${createHash("sha256").update(`${input.winnerContinuationId}:${destOriginId}:${destGen}:${nowIso}`).digest("hex").slice(0, 20)}`;
            db.sqlite.prepare(`
              insert into origin_return_inbox (
                id, kind, work_session_id, workspace_session_id, continuation_id,
                feedback_id, source_submission_id, review_epoch, verdict,
                destination_origin_id, destination_generation, transfer_id,
                status, claim_generation, allowed_next_actions_json, required_actions_json,
                prompt_ref, reviewed_diff_hash, summary_text, created_at, updated_at
              ) values (?, 'continuation', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', 0, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              newDlvId,
              input.workSessionId,
              wsRow.wsId,
              input.winnerContinuationId,
              input.reviewId,
              winnerRow.sourceSubmissionId ? String(winnerRow.sourceSubmissionId) : null,
              Number(winnerRow.reviewEpoch ?? 1),
              String(winnerRow.verdict ?? "changes_requested"),
              destOriginId,
              destGen,
              winnerRow.transferId ? String(winnerRow.transferId) : null,
              String(winnerRow.allowedJson ?? "[]"),
              String(winnerRow.requiredJson ?? "[]"),
              input.winnerContinuationId,
              winnerRow.reviewedDiffHash ? String(winnerRow.reviewedDiffHash) : null,
              winnerRow.feedbackSummary ? String(winnerRow.feedbackSummary) : null,
              nowIso,
              nowIso,
            );
            restoredDeliveryId = newDlvId;
          }
        }
      }

      // Unsuspend winner's outbox row (or leave ready for enqueueReadyContinuations if none existed).
      const unsuspended = db.sqlite.prepare(`
        update dispatch_outbox
           set status = 'pending', available_at = ?, claimed_by = null, claim_expires_at = null, claim_token = null, last_error = null
         where event_type = 'continuation.ready' and aggregate_id = ? and status in ('suspended', 'claimed')
      `).run(nowIso, input.winnerContinuationId);
      restoredOutboxCount = unsuspended.changes;
    } else if (input.disposition === "linked_replacement_verified") {
      if (!input.verifiedSubmissionId) {
        return {
          ok: false as const,
          code: "verified_submission_required",
          message: "linked_replacement_verified requires a verifiedSubmissionId on this work session.",
        };
      }
      const subRow = db.sqlite.prepare(
        "select id, review_epoch as reviewEpoch from work_session_submissions where id = ? and work_session_id = ? limit 1",
      ).get(input.verifiedSubmissionId, input.workSessionId) as { id: string; reviewEpoch: number } | undefined;
      if (!subRow) {
        return {
          ok: false as const,
          code: "verified_submission_not_found",
          message: `Submission ${input.verifiedSubmissionId} does not exist on work session ${input.workSessionId}.`,
        };
      }
      // P2 + K166-11: Verify consistent durable relationship between the supplied
      // submission and this conflict group. Refuse:
      //  - unrelated submissions from the same session
      //  - contradictory existing resulting_submission_id across continuations,
      //    conflict rows, or return-inbox records
      //  - submissions whose review_epoch predates the conflict continuation's epoch
      //    (a legitimate replacement either matches or advances the epoch).
      const linkedContRows = db.sqlite.prepare(`
        select id, review_epoch as reviewEpoch, resulting_submission_id as resultingSubmissionId,
               source_submission_id as sourceSubmissionId, target_origin_id as targetOriginId
          from continuations
         where session_id = ? and review_id = ?
      `).all(input.workSessionId, input.reviewId) as Array<{
        id: string;
        reviewEpoch: number;
        resultingSubmissionId: string | null;
        sourceSubmissionId: string | null;
        targetOriginId: string | null;
      }>;
      const inboxRows = preservedContinuationIds.length > 0
        ? (db.sqlite.prepare(`
            select continuation_id as continuationId, resulting_submission_id as resultingSubmissionId
              from origin_return_inbox
             where work_session_id = ?
               and resulting_submission_id is not null
               and continuation_id in (${preservedContinuationIds.map(() => "?").join(", ")})
          `).all(input.workSessionId, ...preservedContinuationIds) as Array<{
            continuationId: string;
            resultingSubmissionId: string;
          }>)
        : [];

      const observedSubmissionIds = new Set<string>();
      for (const c of linkedContRows) {
        if (c.resultingSubmissionId) observedSubmissionIds.add(c.resultingSubmissionId);
      }
      for (const r of group.rows) {
        if (r.resultingSubmissionId) observedSubmissionIds.add(r.resultingSubmissionId);
      }
      for (const ir of inboxRows) {
        if (ir.resultingSubmissionId) observedSubmissionIds.add(ir.resultingSubmissionId);
      }

      const conflictingIds = [...observedSubmissionIds].filter((id) => id !== input.verifiedSubmissionId);
      if (conflictingIds.length > 0) {
        return {
          ok: false as const,
          code: "verified_submission_conflict",
          message: `Contradictory resulting_submission_id linkage exists for conflict group "${input.reviewId}" (requested=${input.verifiedSubmissionId}, existing=${conflictingIds.join(", ")}). Reconcile with authorized_closure after verifying the authoritative submission.`,
        };
      }

      const directContLink = linkedContRows.some((c) => c.resultingSubmissionId === input.verifiedSubmissionId);
      const conflictTableLink = group.rows.some((r) => r.resultingSubmissionId === input.verifiedSubmissionId);
      const inboxLink = inboxRows.some((ir) => ir.resultingSubmissionId === input.verifiedSubmissionId);
      if (!directContLink && !conflictTableLink && !inboxLink) {
        return {
          ok: false as const,
          code: "verified_submission_not_linked",
          message: `Submission ${input.verifiedSubmissionId} has no durable continuation or return-inbox link to conflict group "${input.reviewId}". Use authorized_closure for unrelated submissions.`,
        };
      }

      const maxContEpoch = linkedContRows.reduce((max, c) => Math.max(max, Number(c.reviewEpoch ?? 0)), 0);
      if (maxContEpoch > 0 && Number(subRow.reviewEpoch ?? 0) < maxContEpoch) {
        return {
          ok: false as const,
          code: "verified_submission_stale_epoch",
          message: `Submission ${input.verifiedSubmissionId} has review_epoch ${subRow.reviewEpoch}, which predates conflict continuation epoch ${maxContEpoch}.`,
        };
      }
      for (const cid of preservedContinuationIds) {
        db.sqlite.prepare(`
          update continuations
             set status = case when status in ('pending', 'claimed', 'dispatched', 'reconciliation_required') then 'completed' else status end,
                 resulting_submission_id = coalesce(resulting_submission_id, ?),
                 consumed_at = coalesce(consumed_at, ?),
                 claim_owner = null,
                 claimed_at = null,
                 claim_expires_at = null
           where id = ?
        `).run(input.verifiedSubmissionId, nowIso, cid);
        db.sqlite.prepare(`
          update origin_return_inbox
             set status = 'resolved', resulting_submission_id = coalesce(resulting_submission_id, ?), resolved_at = coalesce(resolved_at, ?), claimed_by_origin_id = null, claim_expires_at = null, updated_at = ?
           where continuation_id = ? and status in ('available', 'claimed', 'acknowledged', 'quarantined')
        `).run(input.verifiedSubmissionId, nowIso, nowIso, cid);
        const settledOut = db.sqlite.prepare(`
          update dispatch_outbox
             set status = 'completed', completed_at = ?, claimed_by = null, claim_expires_at = null, claim_token = null, last_error = ?
           where event_type = 'continuation.ready' and aggregate_id = ? and status in ('pending', 'claimed', 'suspended')
        `).run(nowIso, `Resolved via verified linked submission ${input.verifiedSubmissionId}`, cid);
        settledOutboxCount += settledOut.changes;
        settledContinuationIds.push(cid);
      }
    } else {
      // authorized_closure
      for (const cid of preservedContinuationIds) {
        db.sqlite.prepare(`
          update continuations
             set status = case when status in ('pending', 'claimed', 'dispatched', 'reconciliation_required') then 'superseded' else status end,
                 claim_owner = null,
                 claimed_at = null,
                 claim_expires_at = null
           where id = ?
        `).run(cid);
        db.sqlite.prepare(`
          update origin_return_inbox
             set status = 'superseded', claimed_by_origin_id = null, claim_expires_at = null, updated_at = ?
           where continuation_id = ? and status in ('available', 'claimed', 'acknowledged', 'quarantined')
        `).run(nowIso, cid);
        const settledOut = db.sqlite.prepare(`
          update dispatch_outbox
             set status = 'completed', completed_at = ?, claimed_by = null, claim_expires_at = null, claim_token = null, last_error = ?
           where event_type = 'continuation.ready' and aggregate_id = ? and status in ('pending', 'claimed', 'suspended')
        `).run(nowIso, `Closed by authorized owner disposition: ${input.reason}`, cid);
        settledOutboxCount += settledOut.changes;
        settledContinuationIds.push(cid);
      }
    }

    // 3. Mark every conflict row in this group resolved atomically, persisting
    //    actor, reason, and evidence references in the SAME transaction so the
    //    audit record survives even if post-commit event publication fails (P2).
    const resolvedDisposition = `resolved:${input.disposition}`;
    const updatedConflicts = db.sqlite.prepare(`
      update continuation_migration_conflicts
         set disposition = ?,
             disposition_reason = ?,
             evidence_refs_json = ?,
             resolved_at = ?,
             resolved_by = ?
       where session_id = ?
         and review_id = ?
         and disposition = 'pending_owner_reconciliation'
    `).run(
      resolvedDisposition,
      input.reason,
      JSON.stringify(input.evidenceRefs),
      nowIso,
      input.actorPrincipalId,
      input.workSessionId,
      input.reviewId,
    );
    if (updatedConflicts.changes !== group.rows.length) {
      throw new Error("Concurrent conflict group mutation during reconciliation");
    }

    return {
      ok: true as const,
      workSessionId: input.workSessionId,
      reviewId: input.reviewId,
      disposition: input.disposition,
      preservedContinuationIds,
      ...(input.winnerContinuationId ? { winnerContinuationId: input.winnerContinuationId } : {}),
      settledContinuationIds,
      ...(restoredDeliveryId ? { restoredDeliveryId } : {}),
      restoredOutboxCount,
      settledOutboxCount,
    };
  });
  return tx.immediate();
}
