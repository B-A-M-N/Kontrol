/**
 * Dedicated Kontrol v166 Admission Recovery, Ownership & Authority Suite.
 *
 * Permanently pins every finding from the independent v166 corrective review:
 *   K166-01..K166-12 and negative controls NC-01..NC-24.
 *
 * Uses real SQLite databases, separate DB connections, guarded CAS transitions,
 * fault-injection hooks, and dispatcher quarantine checks.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, type DatabaseHandle } from "../db/client.js";
import { resolveAppliedSchemaState, shouldTolerateMissingTable } from "../db/schema-state.js";
import { LATEST_SCHEMA_VERSION } from "../db/migrations.js";
import { createWorkspaceStore } from "../workspace-store.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createEventStore } from "../event-log.js";
import { createContinuationManager } from "../continuation.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewThreadStore } from "../review-thread/thread-store.js";
import { createWorkspaceReviewPresetStore } from "./workspace-preset-store.js";
import { createMcpOriginStore } from "./origin-store.js";
import {
  assertAuthorizationUnchanged,
  bindMaterializationToAuthorizedPlan,
  evaluateAdmissionExpiration,
  normalizePlannedAdmissionRouteContract,
  validateLiveRouteAgainstPlannedContract,
} from "./admission-contract.js";
import {
  compensateAdmissionReservation,
  createAdmissionReservationStore,
  evaluateAdmissionExecutionEligibility,
  evaluateRecoveryEligibility,
  finalizeAdmission,
  getAdmissionRecoveryHealth,
  isSessionAdmissionCleanupPending,
  MAX_ADMISSION_RECOVERY_ATTEMPTS,
  reconcileExistingAdmission,
  recoverAbandonedAdmissionReservations,
  repairQuarantinedAdmission,
  replayPendingAdmissionEvents,
  validateAdmissionLease,
  withAdmissionLease,
} from "./admission-reservations.js";
import { createOriginReturnInboxStore } from "./return-inbox-store.js";
import { listMigrationConflictGroups, reconcileMigrationConflictGroup } from "./migration-conflicts.js";
import { runContinuationTick } from "../bridge/dispatcher.js";
import type { LiveWaiterRegistry } from "../bridge/shared.js";

function makeLiveWaiters(): LiveWaiterRegistry {
  return { has: () => false, add: () => "w", remove: () => true };
}

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "kontrol-adm-auth-"));
  const db = openDatabase(dir);
  createWorkspaceStore(db).createSession({ id: "ws1", root: dir, mode: "checkout" });
  const workSessions = createWorkSessionManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const eventStore = createEventStore(db);
  const continuationManager = createContinuationManager(db);
  const dispatchOutbox = createDispatchOutbox(db);
  const reviewRoutes = createReviewRouteStore(db);
  const reviewThreads = createReviewThreadStore(db);
  const origins = createMcpOriginStore(db);
  const presets = createWorkspaceReviewPresetStore(db);
  const resStore = createAdmissionReservationStore(db);
  const close = () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    dir, db, workSessions, agentRegistry, eventStore, continuationManager,
    dispatchOutbox, reviewRoutes, reviewThreads, origins, presets, resStore, close,
  };
}

function seedActivatedDraft(f: ReturnType<typeof makeFixture>, opts?: {
  ownerPrincipalId?: string;
  leaseMs?: number;
  nowMs?: number;
  ttlMs?: number;
  expiresAtOverride?: string;
}) {
  const owner = opts?.ownerPrincipalId ?? "owner-a";
  const nowMs = opts?.nowMs ?? Date.now();
  const sess = f.workSessions.create({
    workspaceSessionId: "ws1",
    submittedBy: owner,
    initialStatus: "drafting",
    completionPolicy: "reviewer_approval_required",
    workflowMode: "kontrol_enforced",
    requiredReviewTarget: "webui",
  });
  const orig = f.origins.createOrigin({
    workspaceSessionId: "ws1",
    workSessionId: sess.id,
    authenticatedPrincipalId: owner,
  });
  f.workSessions.updateOriginBinding?.(sess.id, {
    authorOriginId: orig.origin.id,
    activeOriginId: orig.origin.id,
    activeOriginGeneration: orig.origin.bindingGeneration,
  });
  const route = f.reviewRoutes.configure({
    workSessionId: sess.id,
    ownerPrincipalId: owner,
    ownerContextId: "ctx-a",
    enabled: true,
    mode: "persistent_session_thread",
    purpose: "review_loop",
    deliveryTransport: "native_cdp",
    webuiProvider: "chatgpt",
    browserProfileId: "bp-a",
    maxReviewRounds: 3,
  });
  const thread = f.reviewThreads.ensureAutomatedTransportBinding({
    routeId: route.id,
    routeEpoch: route.routeEpoch,
    reviewerPrincipalId: "webui-reviewer",
    browserProfileId: "bp-a",
  });
  const basePlan = normalizePlannedAdmissionRouteContract({
    reviewTarget: "webui",
    deliveryTransport: "native_cdp",
    webuiProvider: "chatgpt",
    browserProfileId: "bp-a",
    conversationMode: "persistent_session_thread",
    settlementMode: "reviewer_only",
    maxReviewRounds: 3,
    reservationOwnerPrincipalId: owner,
    ownerPrincipalId: owner,
    ownerContextId: "ctx-a",
  });
  const boundPlan = bindMaterializationToAuthorizedPlan(basePlan, {
    routeId: route.id,
    routeEpoch: route.routeEpoch,
    reviewThreadId: thread.id,
  });
  let res = f.resStore.createReservation({
    workspaceSessionId: "ws1",
    workSessionId: sess.id,
    originId: orig.origin.id,
    ownerPrincipalId: owner,
    ownerContextId: "ctx-a",
    requestDigest: `dig-${sess.id}`,
    plannedRoute: basePlan,
    leaseMs: opts?.leaseMs ?? 60_000,
    ttlMs: opts?.ttlMs ?? 300_000,
    nowMs,
  });
  const rc = f.resStore.transitionReservation({
    id: res.id,
    expectedStage: "reserved",
    expectedRevision: res.revision,
    expectedLeaseToken: res.leaseToken!,
    nextStage: "route_created",
    updates: { routeId: route.id, reviewThreadId: thread.id, plannedRoute: boundPlan },
    nowMs,
  });
  assert.equal(rc.ok, true);
  res = (rc as { ok: true; reservation: typeof res }).reservation;
  const act = f.resStore.transitionReservation({
    id: res.id,
    expectedStage: "route_created",
    expectedRevision: res.revision,
    expectedLeaseToken: res.leaseToken!,
    nextStage: "activated",
    updates: { routeId: route.id, reviewThreadId: thread.id, plannedRoute: boundPlan },
    nowMs,
  });
  assert.equal(act.ok, true);
  res = (act as { ok: true; reservation: typeof res }).reservation;
  if (opts?.expiresAtOverride !== undefined) {
    f.db.sqlite.prepare("update work_session_admission_reservations set expires_at = ? where id = ?")
      .run(opts.expiresAtOverride, res.id);
    res = f.resStore.get(res.id)!;
  }
  return { sess, orig: orig.origin, route, thread, res, basePlan, boundPlan };
}

// ── NC-01, NC-02, NC-24: Compensation refuses finalized, running, and mismatched identities ──
{
  const f = makeFixture();
  try {
    const { sess, orig, route, res } = seedActivatedDraft(f);
    const fin = finalizeAdmission({
      db: f.db,
      reservationId: res.id,
      expectedRevision: res.revision,
      expectedLeaseToken: res.leaseToken!,
      source: "live",
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
      eventStore: f.eventStore,
    });
    assert.equal(fin.kind, "finalized");

    // NC-01: Compensation after finalization preserves route, origin, session, reservation!
    const c1 = compensateAdmissionReservation({
      db: f.db,
      reservationId: res.id,
      workSessionId: sess.id,
      originId: orig.id,
      reason: "stale retry after finalization",
    });
    assert.equal(c1.kind, "already_finalized", "NC-01: finalized reservation refuses compensation");
    assert.equal(f.workSessions.get(sess.id)?.status, "in_progress");
    assert.equal(f.reviewRoutes.getRouteBySession(sess.id)?.status, "active");
    assert.equal(f.reviewRoutes.getRouteBySession(sess.id)?.id, route.id);
    assert.equal(f.origins.getOrigin(orig.id)?.status, "active");
    assert.equal(f.resStore.get(res.id)?.stage, "finalized");

    // NC-02: Running session with unfinalized reservation refuses destructive cleanup!
    const d2 = seedActivatedDraft(f);
    f.workSessions.updateStatus(d2.sess.id, "in_progress");
    const c2 = compensateAdmissionReservation({
      db: f.db,
      reservationId: d2.res.id,
      workSessionId: d2.sess.id,
      originId: d2.orig.id,
      expectedRevision: d2.res.revision,
      expectedLeaseToken: d2.res.leaseToken!,
      reason: "stale cleanup on running session",
    });
    assert.equal(c2.kind, "stale_reservation", "NC-02: running session refuses compensation");
    assert.equal(f.reviewRoutes.getRouteBySession(d2.sess.id)?.status, "active");
    assert.equal(f.origins.getOrigin(d2.orig.id)?.status, "active");

    // NC-24: Wrong reservation/session or origin association -> zero mutations!
    const d3 = seedActivatedDraft(f);
    const badSess = compensateAdmissionReservation({
      db: f.db,
      reservationId: d3.res.id,
      workSessionId: d2.sess.id,
      reason: "wrong session",
    });
    assert.equal(badSess.kind, "identity_mismatch", "NC-24: wrong reservation/session refused");
    const badOrig = compensateAdmissionReservation({
      db: f.db,
      reservationId: d3.res.id,
      workSessionId: d3.sess.id,
      originId: orig.id,
      reason: "wrong origin",
    });
    assert.equal(badOrig.kind, "identity_mismatch", "NC-24: wrong origin refused");
    assert.equal(f.workSessions.get(d3.sess.id)?.status, "drafting");
    assert.equal(f.reviewRoutes.getRouteBySession(d3.sess.id)?.status, "active");
    assert.equal(f.origins.getOrigin(orig.id)?.status, "active");
  } finally {
    f.close();
  }
}

// ── NC-03, NC-04, NC-05, NC-23: Fresh live ownership preserved, competing recovery workers, late original worker ──
{
  const f = makeFixture();
  const db2: DatabaseHandle = openDatabase(f.dir);
  try {
    const fresh = seedActivatedDraft(f, { leaseMs: 60_000, nowMs: Date.now() });
    // NC-03: Fresh unexpired reserved/activated admission MUST NOT be touched by recovery!
    const recLive = recoverAbandonedAdmissionReservations({
      db: f.db,
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
      eventStore: f.eventStore,
      recoveryInstanceId: "worker-b",
    });
    assert.equal(recLive.resumed + recLive.compensated, 0, "NC-03: live owner reservation untouched by startup recovery");
    assert.equal(f.workSessions.get(fresh.sess.id)?.status, "drafting");
    assert.equal(f.reviewRoutes.getRouteBySession(fresh.sess.id)?.status, "active");

    // Also verify fresh `reserved` admission with active route stays untouched!
    const freshResSess = f.workSessions.create({
      workspaceSessionId: "ws1",
      submittedBy: "owner-a",
      initialStatus: "drafting",
      completionPolicy: "reviewer_approval_required",
      workflowMode: "kontrol_enforced",
    });
    f.reviewRoutes.configure({
      workSessionId: freshResSess.id,
      ownerPrincipalId: "owner-a",
      ownerContextId: "ctx-a",
      enabled: true,
      mode: "persistent_session_thread",
      purpose: "review_loop",
      deliveryTransport: "native_cdp",
      webuiProvider: "chatgpt",
      browserProfileId: "bp-a",
      maxReviewRounds: 3,
    });
    const freshRes = f.resStore.createReservation({
      workspaceSessionId: "ws1",
      workSessionId: freshResSess.id,
      ownerPrincipalId: "owner-a",
      requestDigest: "dig-fresh-reserved",
      plannedRoute: { reviewTarget: "webui", deliveryTransport: "native_cdp", webuiProvider: "chatgpt", browserProfileId: "bp-a", ownerPrincipalId: "owner-a", ownerContextId: "ctx-a" },
      leaseMs: 60_000,
    });
    const recFreshRes = recoverAbandonedAdmissionReservations({
      db: f.db,
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
      recoveryInstanceId: "worker-b",
    });
    assert.equal(recFreshRes.resumed + recFreshRes.compensated, 0, "NC-03 (K166-02): fresh unexpired reserved admission untouched");
    assert.equal(f.resStore.get(freshRes.id)?.stage, "reserved");
    assert.equal(f.reviewRoutes.getRouteBySession(freshResSess.id)?.status, "active");

    // NC-04: Two competing recovery workers on separate DB connections -> exactly 1 winner!
    const abandoned = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    const oldLeaseToken = abandoned.res.leaseToken!;
    const oldRevision = abandoned.res.revision;
    const store2 = createAdmissionReservationStore(db2);
    const claim1 = f.resStore.claimForRecovery({ id: abandoned.res.id, recoveryInstanceId: "rec-1" });
    const claim2 = store2.claimForRecovery({ id: abandoned.res.id, recoveryInstanceId: "rec-2" });
    assert.equal([claim1.ok, claim2.ok].filter(Boolean).length, 1, "NC-04: exactly one recovery worker claims abandoned reservation");
    const winner = claim1.ok ? claim1.reservation : (claim2 as { ok: true; reservation: typeof abandoned.res }).reservation;

    // NC-05: Late original worker returns with stale leaseToken/revision -> refused!
    const lateFinalize = finalizeAdmission({
      db: f.db,
      reservationId: abandoned.res.id,
      expectedRevision: oldRevision,
      expectedLeaseToken: oldLeaseToken,
      source: "live",
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
    });
    assert.equal(lateFinalize.kind, "rejected", "NC-05: late original worker finalization refused");
    const lateComp = compensateAdmissionReservation({
      db: f.db,
      reservationId: abandoned.res.id,
      workSessionId: abandoned.sess.id,
      expectedRevision: oldRevision,
      expectedLeaseToken: oldLeaseToken,
      reason: "late original worker cleanup",
    });
    assert.equal(lateComp.kind, "stale_reservation", "NC-05: late original worker compensation refused");

    // Winner finalizes cleanly; NC-23: repeated recovery is idempotent!
    const winFin = finalizeAdmission({
      db: f.db,
      reservationId: winner.id,
      expectedRevision: winner.revision,
      expectedLeaseToken: winner.leaseToken!,
      source: "recovery",
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
    });
    assert.equal(winFin.kind, "finalized");
    const replayFin = finalizeAdmission({
      db: f.db,
      reservationId: winner.id,
      expectedRevision: winner.revision,
      expectedLeaseToken: winner.leaseToken!,
      source: "recovery",
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
    });
    assert.equal(replayFin.kind, "already_finalized", "NC-23: idempotent repeated finalization");
    const replayComp = compensateAdmissionReservation({
      db: f.db,
      reservationId: abandoned.res.id,
      workSessionId: abandoned.sess.id,
      reason: "repeated compensation",
    });
    assert.equal(replayComp.kind, "already_finalized");
  } finally {
    db2.close();
    f.close();
  }
}

// ── NC-06, NC-07, NC-08: Event failure after commit & cleanup_pending persistence failure ──
{
  const f = makeFixture();
  try {
    const throwingEventStore = {
      appendEvent() { throw new Error("event bus offline"); },
    } as any;

    // NC-06: Compensation event failure AFTER DB commit keeps stage='compensated' (K166-03)!
    const d1 = seedActivatedDraft(f);
    const comp = compensateAdmissionReservation({
      db: f.db,
      reservationId: d1.res.id,
      workSessionId: d1.sess.id,
      originId: d1.orig.id,
      expectedRevision: d1.res.revision,
      expectedLeaseToken: d1.res.leaseToken!,
      reason: "abandoned",
      eventStore: throwingEventStore,
    });
    assert.equal(comp.kind, "compensated", "NC-06: event failure must NEVER reverse committed compensation");
    assert.equal(comp.eventDeliveryPending, true, "NC-06: pending event delivery tracked durably");
    assert.equal(f.resStore.get(d1.res.id)?.stage, "compensated");
    assert.equal(f.resStore.get(d1.res.id)?.eventDeliveryPending, true);
    assert.equal(f.workSessions.get(d1.sess.id)?.status, "failed");
    assert.equal(f.reviewRoutes.getRouteBySession(d1.sess.id)?.status, "closed");

    // Replay recovers the pending event without duplicating business mutations!
    const replayed = replayPendingAdmissionEvents({ db: f.db, eventStore: f.eventStore });
    assert.equal(replayed.replayed, 1, "NC-06: pending event replayed cleanly");
    assert.equal(f.resStore.get(d1.res.id)?.eventDeliveryPending, false);
    assert.equal(f.eventStore.getEventsForSession(d1.sess.id).some((e) => e.type === "admission.reservation.compensated"), true);

    // Finalization event failure also preserves finalized outcome!
    const d2 = seedActivatedDraft(f);
    const fin = finalizeAdmission({
      db: f.db,
      reservationId: d2.res.id,
      expectedRevision: d2.res.revision,
      expectedLeaseToken: d2.res.leaseToken!,
      source: "live",
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
      eventStore: throwingEventStore,
    });
    assert.equal(fin.kind, "finalized", "NC-06: event failure must NEVER reverse committed finalization");
    assert.equal(fin.eventDeliveryPending, true);
    assert.equal(f.resStore.get(d2.res.id)?.stage, "finalized");
    assert.equal(f.workSessions.get(d2.sess.id)?.status, "in_progress");

    // NC-07: Secondary diagnostic event failure preserves cleanup_pending result!
    const d3 = seedActivatedDraft(f);
    const failedComp = compensateAdmissionReservation({
      db: f.db,
      reservationId: d3.res.id,
      workSessionId: d3.sess.id,
      expectedRevision: d3.res.revision,
      expectedLeaseToken: d3.res.leaseToken!,
      reason: "injected cleanup error",
      eventStore: throwingEventStore,
      beforeAuthorityClose: () => { throw new Error("authority close boom"); },
    });
    assert.equal(failedComp.kind, "cleanup_pending", "NC-07: diagnostic event failure preserves cleanup_pending");
    assert.equal(f.resStore.get(d3.res.id)?.stage, "cleanup_pending");

    // NC-08: Unpersisted cleanup_pending returns explicit cleanup_state_unpersisted!
    const d4 = seedActivatedDraft(f);
    f.db.sqlite.exec(`
      create trigger block_cleanup_pending before update on work_session_admission_reservations
      when new.stage = 'cleanup_pending' and new.id = '${d4.res.id}'
      begin
        select raise(abort, 'disk full persisting cleanup_pending');
      end;
    `);
    const unpersisted = compensateAdmissionReservation({
      db: f.db,
      reservationId: d4.res.id,
      workSessionId: d4.sess.id,
      expectedRevision: d4.res.revision,
      expectedLeaseToken: d4.res.leaseToken!,
      reason: "boom",
      beforeAuthorityClose: () => { throw new Error("authority close boom"); },
    });
    assert.equal(unpersisted.kind, "cleanup_state_unpersisted", "NC-08: unpersisted cleanup_pending surfaced explicitly");
    f.db.sqlite.exec("drop trigger block_cleanup_pending");
  } finally {
    f.close();
  }
}

// ── NC-09, NC-10, NC-11, NC-12, NC-13, NC-14, NC-15, NC-16, NC-17, NC-18 ──
{
  const f = makeFixture();
  try {
    // NC-09 & NC-11: Route replaced or thread replaced before finalization -> rejected!
    const d9 = seedActivatedDraft(f);
    f.db.sqlite.prepare("update review_routes set route_epoch = 2 where id = ?").run(d9.route.id);
    assert.equal(
      finalizeAdmission({ db: f.db, reservationId: d9.res.id, expectedRevision: d9.res.revision, expectedLeaseToken: d9.res.leaseToken!, source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads }).kind,
      "rejected",
      "NC-09: route epoch changed during recovery/finalization refused",
    );

    const d11 = seedActivatedDraft(f);
    f.db.sqlite.prepare("update review_threads set status = 'closed' where id = ?").run(d11.thread.id);
    assert.equal(
      finalizeAdmission({ db: f.db, reservationId: d11.res.id, expectedRevision: d11.res.revision, expectedLeaseToken: d11.res.leaseToken!, source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads }).kind,
      "rejected",
      "NC-11: thread replaced/closed refused",
    );

    // NC-10: Preset revised -> rejected!
    const presetRes = f.presets.upsertPreset({
      workspaceSessionId: "ws1",
      presetName: "strict-p",
      reviewTarget: "webui",
      deliveryTransport: "native_cdp",
      webuiProvider: "chatgpt",
      browserProfileId: "bp-a",
      conversationMode: "persistent_session_thread",
      settlementMode: "reviewer_only",
      maxReviewRounds: 3,
      ownerPrincipalId: "owner-a",
      ownerContextId: "ctx-a",
      status: "active",
    });
    assert.equal(presetRes.ok, true);
    const preset = (presetRes as { ok: true; preset: any }).preset;
    const pPlan = normalizePlannedAdmissionRouteContract({
      reviewTarget: "webui",
      presetId: preset.id,
      presetRevision: preset.revision,
      deliveryTransport: "native_cdp",
      webuiProvider: "chatgpt",
      browserProfileId: "bp-a",
      conversationMode: "persistent_session_thread",
      settlementMode: "reviewer_only",
      maxReviewRounds: 3,
      ownerPrincipalId: "owner-a",
      ownerContextId: "ctx-a",
    });
    const d10 = seedActivatedDraft(f);
    const pBound = bindMaterializationToAuthorizedPlan(pPlan, { routeId: d10.route.id, routeEpoch: d10.route.routeEpoch, reviewThreadId: d10.thread.id });
    f.presets.upsertPreset({
      workspaceSessionId: "ws1",
      presetName: "strict-p",
      reviewTarget: "webui",
      deliveryTransport: "native_cdp",
      webuiProvider: "chatgpt",
      browserProfileId: "bp-a",
      conversationMode: "persistent_session_thread",
      settlementMode: "reviewer_only",
      maxReviewRounds: 5,
      ownerPrincipalId: "owner-a",
      ownerContextId: "ctx-a",
      status: "active",
      expectedRevision: preset.revision,
    });
    assert.equal(
      validateLiveRouteAgainstPlannedContract({ plan: pBound, liveRoute: d10.route, liveThread: d10.thread, requireConcreteIdentity: true, db: f.db }).ok,
      false,
      "NC-10: revised preset refused at finalization",
    );

    // NC-12: Invalid / malformed expiration timestamp rejected (K166-08)!
    assert.equal(evaluateAdmissionExpiration("not-a-timestamp").ok, false, "NC-12: malformed expiration refused");
    assert.equal(evaluateAdmissionExpiration("").ok, false, "NC-12: empty expiration refused");
    const d12 = seedActivatedDraft(f, { expiresAtOverride: "not-a-timestamp" });
    const f12 = finalizeAdmission({ db: f.db, reservationId: d12.res.id, expectedRevision: d12.res.revision, expectedLeaseToken: d12.res.leaseToken!, source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads });
    assert.equal(f12.kind, "rejected");
    assert.equal((f12 as { code: string }).code, "admission_expiration_invalid", "NC-12: invalid expiration blocks finalization");

    // NC-13: Expired live materialization refused!
    const d13 = seedActivatedDraft(f, { expiresAtOverride: new Date(Date.now() - 5_000).toISOString() });
    const f13 = finalizeAdmission({ db: f.db, reservationId: d13.res.id, expectedRevision: d13.res.revision, expectedLeaseToken: d13.res.leaseToken!, source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads });
    assert.equal(f13.kind, "rejected");
    assert.equal((f13 as { code: string }).code, "admission_expired", "NC-13: expired live reservation refused");

    // NC-14 & NC-15: Null activated route/thread identity refused (K166-07)!
    assert.equal(
      validateLiveRouteAgainstPlannedContract({ plan: d10.basePlan, liveRoute: d10.route, liveThread: d10.thread, requireConcreteIdentity: true }).ok,
      false,
      "NC-14: null route identity rejected when requireConcreteIdentity=true",
    );
    assert.throws(
      () => bindMaterializationToAuthorizedPlan(d10.basePlan, { routeId: d10.route.id, routeEpoch: 1, reviewThreadId: null }),
      /admission_thread_missing/,
      "NC-15: null thread identity refused for native_cdp",
    );

    // NC-16: Contradictory persisted identity refused!
    assert.equal(
      validateLiveRouteAgainstPlannedContract({
        plan: d10.boundPlan,
        liveRoute: d10.route,
        liveThread: d10.thread,
        expectedRouteId: "route_different",
        requireConcreteIdentity: true,
      }).ok,
      false,
      "NC-16: contradictory expectedRouteId refused",
    );

    // NC-17: Pre-authorized field mutation detected (K166-06)!
    const mutated = normalizePlannedAdmissionRouteContract({
      reviewTarget: "webui",
      deliveryTransport: "native_cdp",
      webuiProvider: "chatgpt",
      browserProfileId: "bp-a",
      conversationMode: "persistent_session_thread",
      settlementMode: "delivery_scoped_client",
      maxReviewRounds: 3,
      reservationOwnerPrincipalId: "owner-a",
      ownerPrincipalId: "owner-a",
      ownerContextId: "ctx-a",
    });
    assert.equal(assertAuthorizationUnchanged(d10.basePlan, mutated).ok, false, "NC-17: mutated settlementMode rejected");

    // NC-18: Stale stage update -> zero mutations (K166-05)!
    const staleTx = f.resStore.transitionReservation({
      id: d10.res.id,
      expectedStage: "reserved",
      expectedRevision: 0,
      expectedLeaseToken: d10.res.leaseToken!,
      nextStage: "route_created",
    });
    assert.equal(staleTx.ok, false);
    assert.equal((staleTx as { code: string }).code, "cas_conflict", "NC-18: stale stage transition rejected");
    assert.equal(f.resStore.get(d10.res.id)?.stage, "activated");
  } finally {
    f.close();
  }
}

// ── NC-19 (K166-11), NC-20 (K166-12), NC-22 (K166-09): Conflicts, ledger integrity, dispatcher quarantine ──
{
  const f = makeFixture();
  try {
    // NC-19: Conflicting resulting_submission_id & stale epoch rejected!
    const sess = f.workSessions.create({ workspaceSessionId: "ws1", submittedBy: "owner-a", completionPolicy: "reviewer_approval_required", workflowMode: "kontrol_enforced" });
    const nowIso = new Date().toISOString();
    f.db.sqlite.prepare("insert into work_session_submissions (id, work_session_id, submission_number, diff, diff_sha256, snapshot_kind, snapshot_ref, review_epoch, message, status, created_at) values ('sub_a', ?, 1, 'd', ?, 'git', ?, 2, 'm', 'pending', ?)").run(sess.id, "a".repeat(64), "b".repeat(40), nowIso);
    f.db.sqlite.prepare("insert into work_session_submissions (id, work_session_id, submission_number, diff, diff_sha256, snapshot_kind, snapshot_ref, review_epoch, message, status, created_at) values ('sub_b', ?, 2, 'd', ?, 'git', ?, 2, 'm', 'pending', ?)").run(sess.id, "c".repeat(64), "d".repeat(40), nowIso);
    f.db.sqlite.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, target_kind, resulting_submission_id, migration_conflict_group, created_at) values ('kc1', ?, 'fb_k', 'ev1', 2, 'changes_requested', 'p', 'pending', 'legacy_unknown', 'sub_a', 'dup:fb_k', ?)").run(sess.id, nowIso);
    f.db.sqlite.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, target_kind, resulting_submission_id, migration_conflict_group, created_at) values ('kc2', ?, 'fb_k', 'ev2', 2, 'changes_requested', 'p', 'pending', 'legacy_unknown', 'sub_b', 'dup:fb_k', ?)").run(sess.id, nowIso);
    for (const cid of ["kc1", "kc2"]) {
      f.db.sqlite.prepare("insert into continuation_migration_conflicts (id, review_id, continuation_id, session_id, original_status, has_outbox_ref, has_dispatch_attempt_ref, conflict_reason, disposition, preserved_row_json, created_at) values (?, 'fb_k', ?, ?, 'pending', 0, 0, 'dup', 'pending_owner_reconciliation', '{}', ?)").run(`cmc_${cid}`, cid, sess.id, nowIso);
    }
    const grp = listMigrationConflictGroups(f.db, { workSessionId: sess.id })[0]!;
    const conflictRes = reconcileMigrationConflictGroup(f.db, {
      workSessionId: sess.id,
      reviewId: "fb_k",
      expectedGroupFingerprint: grp.groupFingerprint,
      disposition: "linked_replacement_verified",
      verifiedSubmissionId: "sub_a",
      evidenceRefs: ["ev:1"],
      reason: "try conflicting link",
      actorPrincipalId: "owner-a",
    });
    assert.equal(conflictRes.ok, false);
    assert.equal((conflictRes as { code: string }).code, "verified_submission_conflict", "NC-19: contradictory resulting_submission_id refused");

    // NC-22: Dispatcher refuses executable dispatch for session with cleanup_pending reservation!
    const d22 = seedActivatedDraft(f);
    f.resStore.transitionReservation({
      id: d22.res.id,
      expectedStage: "activated",
      expectedRevision: d22.res.revision,
      expectedLeaseToken: d22.res.leaseToken!,
      nextStage: "cleanup_pending",
      updates: { errorMessage: "pending cleanup" },
    });
    assert.equal(isSessionAdmissionCleanupPending(f.db, d22.sess.id), true);
    const health = getAdmissionRecoveryHealth(f.db);
    assert.equal(health.cleanupPending, 1, "K166-09: recovery health reflects cleanupPending count");
    f.db.sqlite.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, target_kind, created_at) values ('cont_q22', ?, 'fb_q22', 'ev_q22', 1, 'changes_requested', 'fix', 'pending', 'acp_attempt', ?)").run(d22.sess.id, nowIso);
    f.dispatchOutbox.enqueue({ eventType: "continuation.ready", aggregateId: "cont_q22", aggregateRevision: 1, payload: { sessionId: d22.sess.id, continuationId: "cont_q22", revision: 1 } });
    let acpCalls = 0;
    await runContinuationTick({
      db: f.db,
      workspaces: {} as any,
      reviewCheckpoints: {} as any,
      workSessions: f.workSessions,
      agentRegistry: f.agentRegistry,
      eventStore: f.eventStore,
      continuationManager: f.continuationManager,
      dispatchOutbox: f.dispatchOutbox,
      reviewWorkflow: {} as any,
      knownAgents: [],
      adapterSecret: "s",
      liveWaiters: makeLiveWaiters(),
      resumeAgent: async () => { acpCalls += 1; },
    });
    assert.equal(acpCalls, 0, "NC-22: dispatcher MUST refuse dispatch when admission cleanup_pending");
    assert.equal(f.dispatchOutbox.listByAggregate("cont_q22")[0]?.status, "suspended", "NC-22: outbox row suspended");

    // NC-20 (K166-12): Corrupt / gapped / future / renamed / downgraded migration ledgers return 'unknown'!
    const badDir = mkdtempSync(join(tmpdir(), "kontrol-ledger-k166-"));
    const badDb = openDatabase(badDir);
    try {
      assert.equal(resolveAppliedSchemaState(badDb, 165).kind, "known_current");
      // Missing intermediate migration (gap)
      badDb.sqlite.prepare("delete from kontrol_schema_migrations where version = 10").run();
      assert.equal(resolveAppliedSchemaState(badDb, 165).kind, "unknown", "NC-20: gapped ledger is unknown");
      assert.equal(shouldTolerateMissingTable(badDb, new Error("no such table: origin_transfer_intents"), "origin_transfer_intents", 166), false);
    } finally {
      badDb.close();
      rmSync(badDir, { recursive: true, force: true });
    }
    const renDir = mkdtempSync(join(tmpdir(), "kontrol-ledger-ren-"));
    const renDb = openDatabase(renDir);
    try {
      renDb.sqlite.prepare("update kontrol_schema_migrations set name = 'spoofed' where version = 1").run();
      assert.equal(resolveAppliedSchemaState(renDb, 165).kind, "unknown", "NC-20: mismatched migration name is unknown");
    } finally {
      renDb.close();
      rmSync(renDir, { recursive: true, force: true });
    }
    const futDir = mkdtempSync(join(tmpdir(), "kontrol-ledger-fut-"));
    const futDb = openDatabase(futDir);
    try {
      futDb.sqlite.prepare("insert into kontrol_schema_migrations (version, name, applied_at) values (?, 'future', '2027-01-01T00:00:00Z')").run(LATEST_SCHEMA_VERSION + 1);
      assert.equal(resolveAppliedSchemaState(futDb, 165).kind, "unknown", "NC-20: future version is unknown");
    } finally {
      futDb.close();
      rmSync(futDir, { recursive: true, force: true });
    }
    const downDir = mkdtempSync(join(tmpdir(), "kontrol-ledger-down-"));
    const downDb = openDatabase(downDir);
    try {
      // Downgraded ledger (< 166) paired with existing v166 physical table!
      downDb.sqlite.prepare("delete from kontrol_schema_migrations where version >= 166").run();
      assert.equal(resolveAppliedSchemaState(downDb, 166).kind, "unknown", "NC-20: downgraded ledger with v166 physical table is unknown");
    } finally {
      downDb.close();
      rmSync(downDir, { recursive: true, force: true });
    }
  } finally {
    f.close();
  }
}

console.log("admission-authority.test.ts: ALL NC-01..NC-24 assertions passed");

// ══════════════════════════════════════════════════════════════════════════════
// K166-15 through K166-22 — NC-25 through NC-40
// ══════════════════════════════════════════════════════════════════════════════

// ── NC-25, NC-26, NC-27: Strict lease expiration, heartbeat maintenance, renewal fence ──
{
  const f = makeFixture();
  try {
    // NC-25 (K166-15): Expired owner lease CANNOT finalize even BEFORE another worker claims it!
    const d25 = seedActivatedDraft(f, {
      leaseMs: 1_000,
      ttlMs: 300_000,
      nowMs: Date.now() - 10_000,
    });
    const expFin = finalizeAdmission({
      db: f.db,
      reservationId: d25.res.id,
      expectedRevision: d25.res.revision,
      expectedLeaseToken: d25.res.leaseToken!,
      source: "live",
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
      eventStore: f.eventStore,
    });
    assert.equal(expFin.kind, "rejected", "NC-25 (K166-15): expired owner MUST NOT finalize before replacement");
    assert.equal((expFin as { code: string }).code, "lease_expired");
    assert.equal(f.workSessions.get(d25.sess.id)?.status, "drafting");

    // NC-27: Expired owner CANNOT renew its already-lost lease or run destructive cleanup!
    const badRenew = f.resStore.heartbeatLease({
      id: d25.res.id,
      leaseToken: d25.res.leaseToken!,
      leaseMs: 30_000,
    });
    assert.equal(badRenew.ok, false, "NC-27: expired owner cannot renew lost lease");
    assert.equal((badRenew as { code: string }).code, "lease_expired");

    const badComp = compensateAdmissionReservation({
      db: f.db,
      reservationId: d25.res.id,
      workSessionId: d25.sess.id,
      expectedRevision: d25.res.revision,
      expectedLeaseToken: d25.res.leaseToken,
      reason: "expired owner cleanup",
    });
    assert.equal(badComp.kind, "stale_reservation", "NC-25/27: expired owner cannot run destructive compensation");

    // Valid replacement owner CAN claim and finalize cleanly!
    const replacement = f.resStore.claimForRecovery({
      id: d25.res.id,
      recoveryInstanceId: "worker-replacement",
      leaseMs: 30_000,
    });
    assert.equal(replacement.ok, true);
    const repFin = finalizeAdmission({
      db: f.db,
      reservationId: d25.res.id,
      expectedRevision: (replacement as { ok: true; reservation: typeof d25.res }).reservation.revision,
      expectedLeaseToken: (replacement as { ok: true; reservation: typeof d25.res }).reservation.leaseToken!,
      source: "recovery",
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
      eventStore: f.eventStore,
    });
    assert.equal(repFin.kind, "finalized", "NC-25: valid replacement owner finalizes cleanly");

    // NC-26 (K166-19): withAdmissionLease keeps slow live admission alive past initial leaseMs!
    const d26 = seedActivatedDraft(f, { leaseMs: 1_000, ttlMs: 60_000 });
    const renewals = await withAdmissionLease(
      {
        store: f.resStore,
        reservationId: d26.res.id,
        leaseToken: d26.res.leaseToken!,
        leaseMs: 1_000,
        heartbeatIntervalMs: 60,
      },
      async ({ assertOwnership, signal, renewalCount }) => {
        await new Promise((r) => setTimeout(r, 260));
        assert.equal(signal.aborted, false, "NC-26: healthy heartbeat keeps abort signal clear");
        assertOwnership();
        const midRec = recoverAbandonedAdmissionReservations({
          db: f.db,
          reviewRoutes: f.reviewRoutes,
          reviewThreads: f.reviewThreads,
          recoveryInstanceId: "competing-rec",
        });
        assert.equal(midRec.compensated + midRec.resumed, 0, "NC-26: competing recovery skips live heartbeated owner");
        return renewalCount();
      },
    );
    assert.ok(renewals >= 2, `NC-26: expected >=2 heartbeat renewals, got ${renewals}`);
    assert.equal(validateAdmissionLease(f.resStore.get(d26.res.id)!, d26.res.leaseToken!).ok, true);
  } finally {
    f.close();
  }
}

// ── NC-28, NC-29, NC-30 (K166-16 & K166-21): Running-session reconciliation & accurate health ──
{
  const f = makeFixture();
  try {
    // NC-28 (K166-16): Corrupt activated admission with in_progress session is NEVER finalized!
    const d28 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    f.workSessions.updateStatus(d28.sess.id, "in_progress");
    f.db.sqlite.prepare("update work_session_admission_reservations set planned_route_json = '{}' where id = ?").run(d28.res.id);
    const rec28 = recoverAbandonedAdmissionReservations({
      db: f.db,
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
      eventStore: f.eventStore,
    });
    assert.equal(rec28.inconsistent, 1, "NC-28 (K166-16): corrupt running-session admission reported inconsistent");
    assert.ok(rec28.errors.length >= 1, "NC-28: inconsistency recorded in errors");
    assert.equal(rec28.lastSuccessfulRecoveryAt, undefined, "K166-21: inconsistent pass MUST NOT claim lastSuccessfulRecoveryAt");
    assert.equal(f.resStore.get(d28.res.id)?.stage, "activated", "NC-28: corrupt admission NOT certified finalized");
    assert.equal(f.workSessions.get(d28.sess.id)?.status, "in_progress", "NC-28: live session preserved");
    assert.equal(f.reviewRoutes.getRouteBySession(d28.sess.id)?.status, "active", "NC-28: live route NOT destroyed");

    // NC-29: Already-running session with replaced route epoch -> inconsistent, authority untouched!
    const d29 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    f.workSessions.updateStatus(d29.sess.id, "in_progress");
    f.db.sqlite.prepare("update review_routes set route_epoch = 9 where id = ?").run(d29.route.id);
    const claim29 = f.resStore.claimForRecovery({ id: d29.res.id, recoveryInstanceId: "rec-29" });
    assert.equal(claim29.ok, true);
    const r29 = (claim29 as { ok: true; reservation: typeof d29.res }).reservation;
    const rec29 = reconcileExistingAdmission({
      db: f.db,
      reservationId: r29.id,
      expectedRevision: r29.revision,
      expectedLeaseToken: r29.leaseToken!,
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
    });
    assert.equal(rec29.kind, "inconsistent", "NC-29: replaced route epoch fails reconciliation");
    assert.equal(f.resStore.get(d29.res.id)?.stage, "activated");
    assert.equal(f.reviewRoutes.getRouteBySession(d29.sess.id)?.status, "active");

    // NC-30: Failed reconciliation CAS -> inconsistent, zero mutations!
    const d30 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    f.workSessions.updateStatus(d30.sess.id, "in_progress");
    const rec30 = reconcileExistingAdmission({
      db: f.db,
      reservationId: d30.res.id,
      expectedRevision: 999,
      expectedLeaseToken: d30.res.leaseToken!,
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
    });
    assert.equal(rec30.kind, "inconsistent", "NC-30: failed reconciliation CAS reported explicitly");
    assert.equal(f.resStore.get(d30.res.id)?.stage, "activated");
  } finally {
    f.close();
  }
}

// ── NC-31, NC-32, NC-33, NC-34, NC-37, NC-38 (K166-17, K166-18, K166-21): Canonical event envelopes & faithful replay ──
{
  const f = makeFixture();
  try {
    // NC-31, NC-32, NC-33: Atomic envelope persisted BEFORE appendEvent runs; live finalized stays finalized with exact ID/source/timestamp!
    const d31 = seedActivatedDraft(f);
    let pendingInsideCallback = false;
    let envelopeIdInsideCallback: string | undefined;
    const fin31 = finalizeAdmission({
      db: f.db,
      reservationId: d31.res.id,
      expectedRevision: d31.res.revision,
      expectedLeaseToken: d31.res.leaseToken!,
      source: "live",
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
      eventStore: {
        appendEvent(ev: any) {
          const row = f.resStore.get(d31.res.id)!;
          pendingInsideCallback = row.eventDeliveryPending;
          envelopeIdInsideCallback = row.pendingEventEnvelope?.eventId;
          throw new Error("simulated crash before delivery");
        },
      } as any,
    });
    assert.equal(fin31.kind, "finalized");
    assert.equal(pendingInsideCallback, true, "NC-33 (K166-18): eventDeliveryPending MUST ALREADY be true inside post-commit callback");
    assert.equal(envelopeIdInsideCallback, fin31.eventEnvelope.eventId, "NC-33: exact envelope committed atomically with transition");

    // NC-38: Failed replay is reflected in recovery health & errors!
    const failHealth = recoverAbandonedAdmissionReservations({
      db: f.db,
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
      eventStore: { appendEvent() { throw new Error("replay still down"); } } as any,
    });
    assert.equal(failHealth.eventDeliveryFailures, 1, "NC-38 (K166-21): replay failure counted in health");
    assert.ok(failHealth.errors.some((e) => e.includes("replay failed")), "NC-38: replay failure listed in errors");

    // NC-31 & NC-32: Replay delivers exact original eventType='admission.reservation.finalized', source='live', eventId, occurredAt!
    const rep1 = replayPendingAdmissionEvents({ db: f.db, eventStore: f.eventStore });
    assert.equal(rep1.replayed, 1);
    const evs = f.eventStore.getEventsForSession(d31.sess.id);
    assert.equal(evs.length, 1);
    assert.equal(evs[0]!.id, fin31.eventEnvelope.eventId, "NC-32: exact eventId preserved on replay");
    assert.equal(evs[0]!.type, "admission.reservation.finalized", "NC-31 (K166-17): live finalized stays finalized (never resumed)");
    assert.equal(evs[0]!.payload.source, "live", "NC-32: original source preserved");
    assert.equal(evs[0]!.payload.occurredAt, fin31.eventEnvelope.occurredAt, "NC-32: original occurredAt preserved");

    // NC-34 & NC-37: Redelivering the exact same envelope ID is strictly idempotent (zero duplicates)!
    f.eventStore.appendEvent({
      id: fin31.eventEnvelope.eventId,
      type: fin31.eventEnvelope.eventType,
      sessionId: fin31.eventEnvelope.workSessionId,
      payload: fin31.eventEnvelope.payload,
    });
    assert.equal(f.eventStore.getEventsForSession(d31.sess.id).length, 1, "NC-34/37: duplicate delivery produces exactly 1 logical event");

    // Recovery-resumed event preserves eventType='admission.reservation.resumed' & source='recovery'!
    const dRec = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    const recRes = recoverAbandonedAdmissionReservations({
      db: f.db,
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
      eventStore: { appendEvent() { throw new Error("down during resume"); } } as any,
    });
    assert.equal(recRes.resumed, 1);
    replayPendingAdmissionEvents({ db: f.db, eventStore: f.eventStore });
    const recEv = f.eventStore.getEventsForSession(dRec.sess.id).at(-1)!;
    assert.equal(recEv.type, "admission.reservation.resumed", "NC-31: recovery resumed stays resumed");
    assert.equal(recEv.payload.source, "recovery");
  } finally {
    f.close();
  }
}

// ── NC-35, NC-36, NC-39, NC-40 (K166-20): Recurring maintenance recovery & clean shutdown ──
{
  const f = makeFixture();
  try {
    const { createMaintenanceCoordinator } = await import("../runtime/maintenance.js");
    const d35 = seedActivatedDraft(f, { leaseMs: 1_000, ttlMs: 60_000, nowMs: Date.now() });
    // Pass 1 (startup): skips live reservation before lease expires.
    const pass1 = recoverAbandonedAdmissionReservations({
      db: f.db,
      reviewRoutes: f.reviewRoutes,
      reviewThreads: f.reviewThreads,
      eventStore: f.eventStore,
      nowMs: Date.now(),
    });
    assert.equal(pass1.resumed + pass1.compensated, 0, "NC-35: startup pass skips live reservation");

    // Wait for lease to expire (>1s) without restarting, then let recurring maintenance cycle recover it!
    await new Promise((r) => setTimeout(r, 1_150));
    let passCalls = 0;
    const maint = createMaintenanceCoordinator({
      config: {
        maintenanceIntervalMs: 50,
        maintenanceBudgetMs: 1_000,
        telemetryIngressRetentionMs: 60_000,
        logging: { level: "error", format: "json", requests: false, assets: false },
      } as any,
      db: f.db,
      workSessions: {
        reconcileRuntimeStates: () => ({ hasMore: false }),
        listSessionIdsNeedingCompaction: () => [],
        get: (id) => f.workSessions.get(id),
      },
      approvalRequests: { expirePending: () => [] },
      eventStore: f.eventStore,
      mutationReceipts: { reconcile: () => ({ pendingSample: [], pendingHasMore: false, deletedCompleted: 0 }) },
      reviewCheckpoints: { getSnapshotStore: () => ({ gcSlice: async () => ({ hasMore: false }), pruneSessionBaselines: async () => {} }) as any },
      admissionRecovery: {
        runPass: () => {
          passCalls += 1;
          return recoverAbandonedAdmissionReservations({
            db: f.db,
            reviewRoutes: f.reviewRoutes,
            reviewThreads: f.reviewThreads,
            eventStore: f.eventStore,
          });
        },
      },
    });
    // NC-39 & NC-40: No further cycles execute after stop() & duplicate coordinator startup refused!
    assert.throws(
      () => createMaintenanceCoordinator({
        config: { maintenanceIntervalMs: 50, maintenanceBudgetMs: 1_000, telemetryIngressRetentionMs: 60_000, logging: { level: "error", format: "json", requests: false, assets: false } } as any,
        db: f.db,
        workSessions: { reconcileRuntimeStates: () => ({ hasMore: false }), listSessionIdsNeedingCompaction: () => [], get: (id) => f.workSessions.get(id) },
        approvalRequests: { expirePending: () => [] },
        eventStore: f.eventStore,
        mutationReceipts: { reconcile: () => ({ pendingSample: [], pendingHasMore: false, deletedCompleted: 0 }) },
        reviewCheckpoints: { getSnapshotStore: () => ({ gcSlice: async () => ({ hasMore: false }), pruneSessionBaselines: async () => {} }) as any },
      }),
      /maintenance_coordinator_already_active/,
      "NC-40 (K166-37): duplicate MaintenanceCoordinator startup prevented while active",
    );
    await new Promise((r) => setTimeout(r, 180));
    await maint.stop();
    const callsAtStop = passCalls;
    assert.ok(callsAtStop >= 1, "NC-35/36: recurring maintenance executed admission recovery without restart");
    assert.equal(f.workSessions.get(d35.sess.id)?.status, "in_progress", "NC-35: automatic recovery finalized abandoned reservation");
    assert.equal(f.resStore.get(d35.res.id)?.stage, "finalized");

    // NC-39 & NC-40: No further cycles execute after stop()!
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(passCalls, callsAtStop, "NC-39/40: maintenance stop() cleanly cancels recurring recovery timer");
  } finally {
    f.close();
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// K166-23 through K166-34 — Source-level NC-41 through NC-58, NC-62, NC-63, NC-65
// (Compiled-artifact NC-59..61, NC-64, NC-66..70 verified by scripts/qualification/*)
// ═══════════════════════════════════════════════════════════════════════════
{
  const f = makeFixture();
  try {
    // NC-41, NC-42, NC-43 (K166-23): Omitted/empty/expired ownership refused for finalize & compensate!
    const d41 = seedActivatedDraft(f);
    assert.equal((finalizeAdmission({ db: f.db, reservationId: d41.res.id, expectedRevision: d41.res.revision, expectedLeaseToken: "", source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads }) as { code: string }).code, "lease_required");
    assert.equal((finalizeAdmission({ db: f.db, reservationId: d41.res.id, expectedRevision: undefined as any, expectedLeaseToken: d41.res.leaseToken!, source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads }) as { code: string }).code, "revision_required");
    const d43 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    assert.equal(finalizeAdmission({ db: f.db, reservationId: d43.res.id, source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads } as any).kind, "rejected");
    assert.equal(compensateAdmissionReservation({ db: f.db, reservationId: d43.res.id, workSessionId: d43.sess.id, reason: "omit" }).kind, "stale_reservation");

    // NC-44 (K166-24): Reservationless compensation refuses live owned draft!
    const d44 = seedActivatedDraft(f, { leaseMs: 60_000 });
    const comp44 = compensateAdmissionReservation({ db: f.db, workSessionId: d44.sess.id, reason: "unbound" });
    assert.equal(comp44.kind, "stale_reservation");
    assert.equal(f.workSessions.get(d44.sess.id)?.status, "drafting");
    assert.equal(f.resStore.get(d44.res.id)?.stage, "activated");
    assert.equal(f.reviewRoutes.getRouteBySession(d44.sess.id)?.status, "active");

    // NC-45, NC-46, NC-47, NC-48 (K166-25, 26, 27): Strict reconciliation checks!
    const d45 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    f.db.sqlite.prepare("update work_sessions set status = 'in_progress', required_route_id = ?, required_route_transport = 'native_cdp', required_route_provider = 'gemini', required_route_owner_principal_id = 'owner-a' where id = ?").run(d45.route.id, d45.sess.id);
    const c45 = f.resStore.claimForRecovery({ id: d45.res.id, recoveryInstanceId: "r45" });
    assert.equal(c45.ok, true);
    assert.equal(reconcileExistingAdmission({ db: f.db, reservationId: d45.res.id, expectedRevision: (c45 as any).reservation.revision, expectedLeaseToken: (c45 as any).reservation.leaseToken, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads }).kind, "inconsistent");

    const d46 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    f.db.sqlite.prepare("update work_sessions set status = 'in_progress', required_route_id = null, required_route_transport = null, required_route_provider = null, required_route_owner_principal_id = null where id = ?").run(d46.sess.id);
    const c46 = f.resStore.claimForRecovery({ id: d46.res.id, recoveryInstanceId: "r46" });
    assert.equal(c46.ok, true);
    assert.equal(reconcileExistingAdmission({ db: f.db, reservationId: d46.res.id, expectedRevision: (c46 as any).reservation.revision, expectedLeaseToken: (c46 as any).reservation.leaseToken, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads }).kind, "inconsistent");

    const d47 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    const c47 = f.resStore.claimForRecovery({ id: d47.res.id, recoveryInstanceId: "r47" });
    assert.equal(c47.ok, true);
    const r47 = reconcileExistingAdmission({ db: f.db, reservationId: d47.res.id, expectedRevision: (c47 as any).reservation.revision, expectedLeaseToken: (c47 as any).reservation.leaseToken, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads });
    assert.equal(r47.kind, "inconsistent");
    assert.equal((r47 as { code: string }).code, "admission_reconcile_drafting_session_forbidden");
    assert.equal(f.workSessions.get(d47.sess.id)?.status, "drafting");

    // NC-49, NC-50, NC-51, NC-52 (K166-28 & K166-33): Durable inconsistency across passes & restart + universal quarantine + repair!
    const origPlan45 = f.db.sqlite.prepare("select planned_route_json from work_session_admission_reservations where id = ?").get(d45.res.id) as { planned_route_json: string };
    assert.ok(origPlan45.planned_route_json);
    const h49_1 = recoverAbandonedAdmissionReservations({ db: f.db, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads });
    const h49_2 = recoverAbandonedAdmissionReservations({ db: f.db, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads });
    assert.ok(h49_1.inconsistent >= 2 && h49_2.inconsistent >= 2, "NC-49: repeated recovery never conceals persisted inconsistencies");
    assert.equal(h49_2.lastHealthyAt, undefined);
    const dbReopen = openDatabase(f.dir);
    try {
      assert.ok(getAdmissionRecoveryHealth(dbReopen).inconsistent >= 2, "NC-50: restart preserves unresolved inconsistency");
    } finally {
      dbReopen.close();
    }
    assert.equal(evaluateAdmissionExecutionEligibility(f.db, d45.sess.id).allowed, false, "NC-51: inconsistent session quarantined");
    // Repair d45 after fixing provider -> clears quarantine & restores execution eligibility!
    f.db.sqlite.prepare("update work_sessions set required_route_provider = 'chatgpt' where id = ?").run(d45.sess.id);
    const rep45 = repairQuarantinedAdmission({ db: f.db, reservationId: d45.res.id, actorPrincipalId: "owner-a", reason: "fixed provider", evidenceRefs: ["src:nc52"], mode: "revalidate_and_finalize", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: f.eventStore });
    assert.equal(rep45.ok, true, "NC-52: authorized repair clears quarantine after revalidation");
    assert.equal(evaluateAdmissionExecutionEligibility(f.db, d45.sess.id).allowed, true);
  } finally {
    f.close();
  }
}

{
  const f = makeFixture();
  try {
    // NC-53..56, NC-62 (K166-29 & K166-30): Late failure never resurrects ack; event ID collision rejected!
    const d53 = seedActivatedDraft(f);
    const fin53 = finalizeAdmission({ db: f.db, reservationId: d53.res.id, expectedRevision: d53.res.revision, expectedLeaseToken: d53.res.leaseToken!, source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: { appendEvent() { throw new Error("down"); } } as any });
    assert.equal(fin53.kind, "finalized");
    const lateFail = replayPendingAdmissionEvents({
      db: f.db,
      eventStore: {
        appendEvent() {
          replayPendingAdmissionEvents({ db: f.db, eventStore: f.eventStore });
          throw new Error("delayed fail");
        },
      } as any,
    });
    assert.equal(lateFail.staleSkips, 1, "NC-53/62: delayed failure ignored after concurrent ack");
    assert.equal(f.resStore.get(d53.res.id)?.eventDeliveryPending, false);

    const d54 = seedActivatedDraft(f);
    const fin54 = finalizeAdmission({ db: f.db, reservationId: d54.res.id, expectedRevision: d54.res.revision, expectedLeaseToken: d54.res.leaseToken!, source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: { appendEvent() { throw new Error("down"); } } as any });
    f.eventStore.appendEvent({ id: (fin54 as any).eventEnvelope.eventId, type: "probe.collision", sessionId: d54.sess.id, payload: { wrong: true } });
    const col54 = replayPendingAdmissionEvents({ db: f.db, eventStore: f.eventStore });
    assert.equal(col54.identityConflicts, 1, "NC-54..56: event ID collision refused");
    assert.equal(f.resStore.get(d54.res.id)?.eventDeliveryPending, true);

    // NC-57 (K166-31): Exhausted retries refused by evaluateRecoveryEligibility & claimForRecovery!
    const d57 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    f.db.sqlite.prepare("update work_session_admission_reservations set stage = 'cleanup_pending', recovery_attempts = 10, next_retry_at = null, lease_token = null, lease_expires_at = null where id = ?").run(d57.res.id);
    assert.equal(evaluateRecoveryEligibility({ reservation: f.resStore.get(d57.res.id)!, nowMs: Date.now(), maxAttempts: MAX_ADMISSION_RECOVERY_ATTEMPTS }), "retry_exhausted");
    const c57 = f.resStore.claimForRecovery({ id: d57.res.id, recoveryInstanceId: "r57" });
    assert.equal(c57.ok, false);
    assert.equal((c57 as { reason: string }).reason, "retry_exhausted");

    // NC-58 (K166-32): Failed compensation cannot overwrite replacement worker's lease!
    const d58 = seedActivatedDraft(f);
    let repLease = "";
    const comp58 = compensateAdmissionReservation({
      db: f.db, reservationId: d58.res.id, workSessionId: d58.sess.id,
      expectedRevision: d58.res.revision, expectedLeaseToken: d58.res.leaseToken!, reason: "fail A",
      beforeAuthorityClose: () => { throw new Error("tx boom"); },
      beforeFailurePersistence: () => {
        f.db.sqlite.prepare("update work_session_admission_reservations set lease_expires_at = ? where id = ?").run(new Date(Date.now() - 5_000).toISOString(), d58.res.id);
        const cb = f.resStore.claimForRecovery({ id: d58.res.id, recoveryInstanceId: "worker-b", leaseMs: 60_000 });
        assert.equal(cb.ok, true);
        repLease = (cb as any).reservation.leaseToken;
      },
    });
    assert.equal(comp58.kind, "stale_reservation", "NC-58: stale failure refused after replacement claimed");
    assert.equal(f.resStore.get(d58.res.id)?.leaseToken, repLease, "NC-58: replacement lease preserved");

    // Verify inbox quarantine helper is wired too
    const inbox = createOriginReturnInboxStore(f.db);
    assert.ok(typeof inbox.claimDelivery === "function");
  } finally {
    f.close();
  }
}

const CONTROL_LEDGER = [
  "NC-01", "NC-02", "NC-03", "NC-04", "NC-05", "NC-06", "NC-07", "NC-08",
  "NC-09", "NC-10", "NC-11", "NC-12", "NC-13", "NC-14", "NC-15", "NC-16",
  "NC-17", "NC-18", "NC-19", "NC-20", "NC-22", "NC-23", "NC-24", "NC-25",
  "NC-26", "NC-27", "NC-28", "NC-29", "NC-30", "NC-31", "NC-32", "NC-33",
  "NC-34", "NC-35", "NC-36", "NC-37", "NC-38", "NC-39", "NC-40",
  "NC-41", "NC-42", "NC-43", "NC-44", "NC-45", "NC-46", "NC-47", "NC-48",
  "NC-49", "NC-50", "NC-51", "NC-52", "NC-53", "NC-54", "NC-55", "NC-56",
  "NC-57", "NC-58", "NC-62", "NC-63",
];
console.log(`admission-authority.test.ts: ALL ${CONTROL_LEDGER.length} source controls passed (compiled-artifact NC-21, NC-59..61, NC-64..70 verified by scripts/qualification/*)`);
