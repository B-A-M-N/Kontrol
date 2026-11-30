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
  /** Bounded page size per drain (default 50). */
  pageSize?: number;
}

export interface ReplacementDrainResult {
  examined: number;
  materialized: number;
  failed: number;
  nextAfterId?: string;
}

/**
 * Drain pending replacement obligations. Bounded, idempotent, restart-safe.
 * Returns the last examined obligation ID for cursor continuation.
 */
export function drainReplacementObligations(deps: ReplacementMaterializationDeps): ReplacementDrainResult {
  const pageSize = deps.pageSize ?? 50;
  const rows = deps.db.sqlite.prepare(`
    select * from reviewer_invocation_replacement_obligations
     where status = 'pending'
     order by created_at asc limit ?
  `).all(pageSize) as unknown as ReplacementObligationRow[];
  let materialized = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const invocationId = materializeReplacementInvocation(deps, row);
      deps.db.sqlite.prepare(`
        update reviewer_invocation_replacement_obligations
           set status = 'materialized',
               materialized_invocation_id = ?,
               completed_at = ?
         where id = ? and status = 'pending'
      `).run(invocationId, new Date().toISOString(), row.id);
      materialized++;
    } catch (error) {
      failed++;
      const attempts = row.attempts + 1;
      const message = error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400);
      // Bounded retry budget: after 5 attempts the obligation is parked as
      // `blocked` with the actionable error recorded — it leaves the
      // automatic scan (operator-visible), never silently re-scanned.
      const nextStatus = attempts >= 5 ? "blocked" : "pending";
      deps.db.sqlite.prepare(`
        update reviewer_invocation_replacement_obligations
           set attempts = ?, last_error = ?, status = ?
         where id = ?
      `).run(attempts, message, nextStatus, row.id);
    }
  }
  return {
    examined: rows.length,
    materialized,
    failed,
    ...(rows.length === pageSize && rows.at(-1) ? { nextAfterId: rows.at(-1)!.id } : {}),
  };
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
    protocol: string | null;
    oldEnrollmentId: string | null;
  } | undefined;
  if (!superseded) throw new Error(`superseded invocation ${row.superseded_invocation_id} no longer exists`);

  // K18-011: never reuse the superseded handoff authority. Locate the ACTIVE
  // handoff for the work session under the NEW route epoch; if the review
  // workflow has not yet materialized one, the obligation stays pending for a
  // bounded number of attempts (the workflow materializes it after
  // supersession) and then parks as blocked with an actionable error.
  const activeHandoff = db.sqlite.prepare(`
    select h.id, h.status
      from review_handoffs h
      join review_routes r on r.work_session_id = h.work_session_id
     where h.work_session_id = ?
       and r.id = ?
       and r.route_epoch = ?
       and r.status = 'active'
       and h.status not in ('closed', 'feedback_committed')
     order by h.created_at desc limit 1
  `).get(row.work_session_id, row.route_id, row.new_route_epoch) as { id: string; status: string } | undefined;
  if (!activeHandoff) {
    throw new Error(
      `no active handoff under replacement route epoch ${row.new_route_epoch} yet; the canonical review workflow materializes the replacement handoff (K18-011: superseded handoff authority is never reused)`,
    );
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
    handoffId: activeHandoff.id,
    workSessionId: superseded.workSessionId,
    workspaceSessionId: superseded.workspaceSessionId,
    ...(superseded.submissionId ? { submissionId: superseded.submissionId } : {}),
    ...(superseded.reviewEpoch !== null ? { reviewEpoch: superseded.reviewEpoch } : {}),
    ...(superseded.packetSha256 ? { packetSha256: superseded.packetSha256 } : {}),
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
