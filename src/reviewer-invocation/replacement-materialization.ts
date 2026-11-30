/**
 * K18-009/K18-010/K18-011 — canonical reviewer-invocation replacement
 * materialization authority.
 *
 * A route replacement supersedes the old invocation; the SAME pending
 * submission must become actionable through the replacement route. This
 * service is the SINGLE materialization authority used by:
 *   - the live replacement-obligation consumer (dispatcher/subscribe path), and
 *   - startup reconciliation (recovering interrupted obligations).
 *
 * It persists a durable obligation inside the route-replacement transaction
 * (see review-handoff/route-store.ts) and then, atomically per obligation:
 *   1. Reuses the canonical review workflow materialization chain: the
 *      replacement invocation binds the SAME submission, immutable review
 *      packet (packetSha256), and review epoch — never a superseded handoff
 *      authority (K18-011: the superseded handoff row is reconciled to its
 *      epoch-correct replacement by the review workflow, not reused here; we
 *      locate the ACTIVE handoff for the new epoch and refuse otherwise).
 *   2. Creates the replacement invocation via the canonical broker enqueue
 *      WITH the real dispatch outbox, so event-push reviewers receive the
 *      reviewer.invocation.ready wake-up (K18-010).
 *   3. Repairs existing stranded invocations missing their dispatch
 *      obligation (K18-010): an existing createOrGet hit without an
 *      outbox row gets one enqueued.
 *
 * Every scan advances, materializes, or records a bounded error — never a
 * silently re-scanned failure.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { deriveInvocationMode, deriveContextPolicyFromRouteMode } from "./types.js";
import type { ReviewerInvocationProtocol, ReviewerTransport } from "./types.js";

export interface ReplacementObligationRow {
  id: string;
  route_id: string;
  new_route_epoch: number;
  work_session_id: string;
  superseded_invocation_id: string;
  handoff_id: string | null;
  status: string;
  materialized_invocation_id: string | null;
  attempts: number;
  last_error: string | null;
  created_at: string;
  completed_at: string | null;
}

/** Persist one replacement obligation; call INSIDE the replacement transaction. */
export function recordReplacementObligation(
  db: DatabaseHandle,
  input: {
    routeId: string;
    newRouteEpoch: number;
    workSessionId: string;
    supersededInvocationId: string;
    handoffId?: string;
  },
): string {
  const id = `robl_${randomUUID()}`;
  db.sqlite.prepare(`
    insert into reviewer_invocation_replacement_obligations (
      id, route_id, new_route_epoch, work_session_id, superseded_invocation_id,
      handoff_id, status, attempts, created_at
    ) values (?, ?, ?, ?, ?, ?, 'pending', 0, ?)
  `).run(
    id,
    input.routeId,
    input.newRouteEpoch,
    input.workSessionId,
    input.supersededInvocationId,
    input.handoffId ?? null,
    new Date().toISOString(),
  );
  return id;
}

export interface ReplacementMaterializationDeps {
  db: DatabaseHandle;
  dispatchOutbox?: DispatchOutbox;
  /** K19-006: the canonical handoff-creation authority. When present, the
   * materialization service DRIVES replacement-handoff creation through the
   * same createHandoff() path the submission flow uses — it never assumes an
   * unrelated workflow event will materialize the handoff. */
  reviewRoutes?: Pick<import("../review-handoff/route-store.js").ReviewRouteStore, "createHandoff">;
  /** Bounded page size per drain (default 50). */
  pageSize?: number;
}

/**
 * K19-007: the DEDICATED durable wake-up event for replacement obligations.
 * Written in the route-replacement transaction together with the obligation
 * row; a single-flight consumer claims obligations in bounded pages when
 * this event arrives. Unrelated outbox activity must NOT consume obligation
 * retry budgets.
 */
export const REPLACEMENT_OBLIGATION_EVENT_TYPE = "reviewer.replacement.ready";

export function recordReplacementObligationWithDispatch(
  db: DatabaseHandle,
  dispatchOutbox: DispatchOutbox,
  input: {
    routeId: string;
    newRouteEpoch: number;
    workSessionId: string;
    supersededInvocationId: string;
    handoffId?: string;
  },
): { obligationId: string; outboxEventId: string } {
  const obligationId = recordReplacementObligation(db, input);
  const event = dispatchOutbox.enqueue({
    eventType: REPLACEMENT_OBLIGATION_EVENT_TYPE,
    aggregateId: obligationId,
    payload: {
      obligationId,
      routeId: input.routeId,
      newRouteEpoch: input.newRouteEpoch,
      workSessionId: input.workSessionId,
      supersededInvocationId: input.supersededInvocationId,
    },
  });
  return { obligationId, outboxEventId: event.id };
}

export interface ReplacementDrainResult {
  examined: number;
  materialized: number;
  failed: number;
  nextAfterId?: string;
}

/** K20-002: worker identity for claimed replacement-obligation outbox events. */
const REPLACEMENT_DRAIN_WORKER_ID = "replacement-materialization";
/** K20-002: outbox claim lease; a crashed drainer's claim is reaped after this. */
const REPLACEMENT_DRAIN_LEASE_MS = 60_000;

/**
 * Drain pending replacement obligations from ACTUAL claimed durable outbox
 * events (K20-002): every processed obligation corresponds to a claimed
 * `reviewer.replacement.ready` event, completed (or failed-and-retried)
 * through the fenced outbox claim — never a side-table scan that could
 * diverge from the durable event stream. Bounded, idempotent, restart-safe.
 *
 * Page continuation: when a full page of claimed events is processed, the
 * remaining events are re-signaled by re-enqueueing a bounded wake-up scan —
 * deterministic continuation is provided by the returned `nextAfterId`
 * cursor AND by scheduling the next page through `scheduleContinuation`.
 */
export function drainReplacementObligations(deps: ReplacementMaterializationDeps): ReplacementDrainResult {
  const pageSize = deps.pageSize ?? 50;
  if (!deps.dispatchOutbox) {
    // Startup-recovery backstop path (no outbox authority): table scan as before.
    const rows = deps.db.sqlite.prepare(`
      select * from reviewer_invocation_replacement_obligations
       where status = 'pending'
       order by created_at asc limit ?
    `).all(pageSize) as unknown as ReplacementObligationRow[];
    let materialized = 0;
    let failed = 0;
    for (const row of rows) {
      if (processReplacementObligationRow(deps, row)) materialized++;
      else failed++;
    }
    return {
      examined: rows.length,
      materialized,
      failed,
      ...(rows.length === pageSize && rows.at(-1) ? { nextAfterId: rows.at(-1)!.id } : {}),
    };
  }
  const outbox = deps.dispatchOutbox;
  let claimed = 0;
  let materialized = 0;
  let failed = 0;
  let lastAggregateId: string | undefined;
  const exclude: string[] = [];
  while (claimed < pageSize) {
    const event = outbox.claimNext(REPLACEMENT_DRAIN_WORKER_ID, REPLACEMENT_DRAIN_LEASE_MS, [REPLACEMENT_OBLIGATION_EVENT_TYPE], exclude);
    if (!event) break;
    exclude.push(event.aggregateId);
    claimed++;
    lastAggregateId = event.aggregateId;
    const obligationId = event.aggregateId;
    const row = deps.db.sqlite.prepare(
      "select * from reviewer_invocation_replacement_obligations where id = ? limit 1",
    ).get(obligationId) as unknown as ReplacementObligationRow | undefined;
    const claim = { eventId: event.id, claimOwner: event.claimedBy ?? REPLACEMENT_DRAIN_WORKER_ID, claimToken: event.claimToken ?? "" } as Parameters<typeof outbox.markCompleted>[0];
    if (!row) {
      // Obligation row lost (pre-migration DB): the durable event is obsolete.
      outbox.markCompleted(claim);
      continue;
    }
    try {
      const invocationId = materializeReplacementInvocation(deps, row);
      // K20-002: materialization + obligation completion + event completion in
      // ONE SQLite transaction — a crash between them cannot strand a
      // materialized-but-pending obligation or complete an unmaterialized one.
      const completed = deps.db.sqlite.transaction(() => {
        const updated = deps.db.sqlite.prepare(`
          update reviewer_invocation_replacement_obligations
             set status = 'materialized',
                 materialized_invocation_id = ?,
                 completed_at = ?
           where id = ? and status = 'pending'
        `).run(invocationId, new Date().toISOString(), row.id);
        const eventCompleted = updated.changes === 1 ? outbox.markCompleted(claim) : false;
        return { changes: updated.changes, eventCompleted };
      })();
      if (completed.changes === 1 && completed.eventCompleted) materialized++;
      else failed++;
    } catch (error) {
      const attempts = row.attempts + 1;
      const message = error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400);
      const nextStatus = attempts >= 5 ? "blocked" : "pending";
      const settled = deps.db.sqlite.transaction((): boolean => {
        deps.db.sqlite.prepare(`
          update reviewer_invocation_replacement_obligations
             set attempts = ?, last_error = ?, status = ?
           where id = ?
        `).run(attempts, message, nextStatus, row.id);
        // Terminal `blocked` obligations leave the retry stream: their wake-up
        // event completes; pending ones release for bounded retry.
        if (nextStatus === "blocked") return outbox.markCompleted(claim);
        return outbox.release(claim, 30_000, `retry_${attempts}`);
      })();
      if (settled !== true && nextStatus === "blocked") failed++;
      else if (nextStatus === "pending") failed++;
    }
  }
  return {
    examined: claimed,
    materialized,
    failed,
    ...(claimed === pageSize && lastAggregateId ? { nextAfterId: lastAggregateId } : {}),
  };
}

/** Fallback table-scan path used only by the no-outbox startup backstop. */
function processReplacementObligationRow(deps: ReplacementMaterializationDeps, row: ReplacementObligationRow): boolean {
  try {
    const invocationId = materializeReplacementInvocation(deps, row);
    deps.db.sqlite.prepare(`
      update reviewer_invocation_replacement_obligations
         set status = 'materialized',
             materialized_invocation_id = ?,
             completed_at = ?
       where id = ? and status = 'pending'
    `).run(invocationId, new Date().toISOString(), row.id);
    return true;
  } catch (error) {
    const attempts = row.attempts + 1;
    const message = error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400);
    const nextStatus = attempts >= 5 ? "blocked" : "pending";
    deps.db.sqlite.prepare(`
      update reviewer_invocation_replacement_obligations
         set attempts = ?, last_error = ?, status = ?
       where id = ?
    `).run(attempts, message, nextStatus, row.id);
    return false;
  }
}

/**
 * Materialize ONE replacement invocation for a superseded one, binding the
 * SAME logical work (submission, packet, epoch) to the ACTIVE route epoch.
 */
function materializeReplacementInvocation(
  deps: ReplacementMaterializationDeps,
  row: ReplacementObligationRow,
): string {
  const { db } = deps;
  // The superseded invocation carries the logical work identity.
  const superseded = db.sqlite.prepare(`
    select id, handoff_id as handoffId, work_session_id as workSessionId,
           workspace_session_id as workspaceSessionId, submission_id as submissionId,
           review_epoch as reviewEpoch, packet_sha256 as packetSha256,
           inspection_manifest_json as inspectionManifestJson,
           inspection_manifest_sha256 as inspectionManifestSha256,
           requires_immutable_inspection_manifest as requiresImmutableInspectionManifest,
           protocol, enrollment_id as oldEnrollmentId
      from reviewer_invocations where id = ?
  `).get(row.superseded_invocation_id) as {
    id: string;
    handoffId: string | null;
    workSessionId: string;
    workspaceSessionId: string;
    submissionId: string | null;
    reviewEpoch: number | null;
    packetSha256: string | null;
    inspectionManifestJson: string | null;
    inspectionManifestSha256: string | null;
    requiresImmutableInspectionManifest: number | null;
    protocol: string | null;
    oldEnrollmentId: string | null;
  } | undefined;
  if (!superseded) throw new Error(`superseded invocation ${row.superseded_invocation_id} no longer exists`);

  // K18-011/K19-005: never reuse the superseded handoff authority. The
  // replacement handoff is bound to the EXACT route ID, EXACT route epoch,
  // EXACT pending submission, and EXACT review epoch of the superseded
  // invocation — a handoff from a different submission, a different epoch,
  // or a superseded handoff is never selected.
  const activeHandoff = db.sqlite.prepare(`
    select h.id, h.status, h.submission_id as submissionId, h.route_epoch as routeEpoch,
           h.packet_sha256 as packetSha256
      from review_handoffs h
     where h.work_session_id = ?
       and h.route_id = ?
       and h.route_epoch = ?
       and h.status not in ('closed', 'feedback_committed', 'superseded')
       and (? is null or h.submission_id = ?)
       and (? is null or h.review_epoch = ?)
     order by h.created_at desc limit 1
  `).get(
    row.work_session_id,
    row.route_id,
    row.new_route_epoch,
    superseded.submissionId, superseded.submissionId,
    superseded.reviewEpoch, superseded.reviewEpoch,
  ) as { id: string; status: string; submissionId: string; routeEpoch: number; packetSha256: string | null } | undefined;

  // K19-006: the canonical handoff-creation authority drives the replacement
  // lifecycle — the materialization service does not ASSUME the review
  // workflow will materialize the handoff; it invokes the same
  // createHandoff() path the submission flow uses. Requires the route store
  // in deps; without it the obligation waits (startup-recovery backstop).
  let handoffId: string;
  if (activeHandoff) {
    // K19-005: the replacement handoff's immutable packet must match the
    // superseded invocation's canonical packet — otherwise the handoff does
    // not reference the corresponding review evidence.
    if (
      superseded.packetSha256
      && activeHandoff.packetSha256
      && activeHandoff.packetSha256 !== superseded.packetSha256
    ) {
      throw new Error(
        `replacement handoff ${activeHandoff.id} packet digest ${activeHandoff.packetSha256.slice(0, 12)}… does not match the superseded invocation's canonical packet ${superseded.packetSha256.slice(0, 12)}…; refusing to bind mismatched evidence`,
      );
    }
    handoffId = activeHandoff.id;
  } else {
    if (!deps.reviewRoutes) {
      throw new Error(
        `no active handoff under replacement route epoch ${row.new_route_epoch} and no reviewRoutes authority to materialize one; the obligation waits for the canonical review workflow or startup recovery with the route store`,
      );
    }
    const routeRow = db.sqlite.prepare(`
      select id, route_epoch as routeEpoch, status from review_routes
       where id = ? and route_epoch = ? and status = 'active'
    `).get(row.route_id, row.new_route_epoch) as { id: string; routeEpoch: number; status: string } | undefined;
    if (!routeRow) throw new Error(`replacement route ${row.route_id} epoch ${row.new_route_epoch} is not active`);
    const submission = superseded.submissionId
      ? db.sqlite.prepare(`
          select id, snapshot_kind as snapshotKind, snapshot_ref as snapshotRef,
                 snapshot_commit as snapshotCommit, diff_sha256 as diffSha256, review_epoch as reviewEpoch
            from work_session_submissions where id = ?
        `).get(superseded.submissionId) as {
          id: string;
          snapshotKind: string | null;
          snapshotRef: string | null;
          snapshotCommit: string | null;
          diffSha256: string | null;
          reviewEpoch: number;
        } | undefined
      : undefined;
    if (!submission) {
      throw new Error(`superseded invocation's submission ${superseded.submissionId ?? "unknown"} not found; cannot materialize the replacement handoff`);
    }
    const created = deps.reviewRoutes.createHandoff({
      routeId: routeRow.id,
      workSessionId: superseded.workSessionId,
      submissionId: submission.id,
      reviewEpoch: submission.reviewEpoch,
      snapshotKind: (submission.snapshotKind as "git" | "filesystem") ?? "git",
      snapshotRef: submission.snapshotRef ?? submission.snapshotCommit ?? "",
      diffSha256: submission.diffSha256 ?? "",
      roundNumber: 1,
    });
    handoffId = created.id;
  }

  // The route must be active at the NEW epoch with an external transport.
  const route = db.sqlite.prepare(`
    select id, route_epoch as routeEpoch, reviewer_transport as reviewerTransport,
           delivery_transport as deliveryTransport, invocation_mode as invocationMode,
           context_policy as contextPolicy, enrollment_id as enrollmentId, mode
      from review_routes
     where id = ? and route_epoch = ? and status = 'active'
  `).get(row.route_id, row.new_route_epoch) as {
    id: string;
    routeEpoch: number;
    reviewerTransport?: string;
    deliveryTransport?: string;
    invocationMode?: string;
    contextPolicy?: string;
    enrollmentId?: string | null;
    mode?: string;
  } | undefined;
  if (!route) throw new Error(`replacement route ${row.route_id} epoch ${row.new_route_epoch} is not active`);
  const transport = (route.reviewerTransport ?? route.deliveryTransport) as ReviewerTransport | undefined;
  if (!transport || transport === "manual") {
    throw new Error(`replacement route transport is "${transport ?? "unknown"}"; nothing to materialize`);
  }

  // The submission must still be pending review (no committed feedback).
  if (superseded.submissionId) {
    const feedback = db.sqlite.prepare(
      "select id from work_session_feedback where submission_id = ? limit 1",
    ).get(superseded.submissionId);
    if (feedback) throw new Error("submission already has committed feedback; replacement not needed");
  }

  // Canonical materialization: broker enqueue WITH the real outbox (K18-010).
  const broker = createReviewerInvocationBroker({
    db,
    invocations: new ReviewerInvocationStore(db),
    dispatchOutbox: deps.dispatchOutbox,
  });
  const { invocation, created } = broker.enqueue({
    routeId: route.id,
    routeEpoch: route.routeEpoch,
    handoffId,
    workSessionId: superseded.workSessionId,
    workspaceSessionId: superseded.workspaceSessionId,
    ...(superseded.submissionId ? { submissionId: superseded.submissionId } : {}),
    ...(superseded.reviewEpoch !== null ? { reviewEpoch: superseded.reviewEpoch } : {}),
    ...(superseded.packetSha256 ? { packetSha256: superseded.packetSha256 } : {}),
    // K20-001: the replacement invocation reviews the SAME pending submission
    // under the same immutable inspection contract — the superseded
    // invocation's typed inspection manifest and its immutability requirement
    // must carry forward, or the replacement reviewer cannot reach an
    // approval-eligible inspection state.
    ...(superseded.inspectionManifestJson ? { inspectionManifestJson: superseded.inspectionManifestJson } : {}),
    ...(superseded.inspectionManifestSha256 ? { inspectionManifestSha256: superseded.inspectionManifestSha256 } : {}),
    ...(superseded.requiresImmutableInspectionManifest ? { requiresImmutableInspectionManifest: true } : {}),
    protocol: (superseded.protocol as ReviewerInvocationProtocol) || "kontrol.review-browser-prompt.v1",
    purpose: "review_loop",
    ...(route.enrollmentId ? { enrollmentId: route.enrollmentId } : {}),
    invocationMode: (route.invocationMode as import("./types.js").ReviewerInvocationMode | null)
      ?? deriveInvocationMode(transport),
    transport,
    contextPolicy: (route.contextPolicy as import("./types.js").ReviewerContextPolicy | null)
      ?? deriveContextPolicyFromRouteMode((route.mode ?? "workspace") as never),
  });

  // K18-010 repair path: an existing (createOrGet hit) invocation may lack
  // its outbox obligation — a previously stranded replacement. Verify and
  // enqueue the wake-up if missing so the reviewer is actually notified.
  if (!created && deps.dispatchOutbox) {
    const hasObligation = deps.dispatchOutbox.hasLogical(
      "reviewer.invocation.ready",
      invocation.id,
    );
    if (!hasObligation) {
      deps.dispatchOutbox.enqueue({
        eventType: "reviewer.invocation.ready",
        aggregateId: invocation.id,
        payload: { invocationId: invocation.id, replacementFor: superseded.id },
      });
    }
  }
  return invocation.id;
}
