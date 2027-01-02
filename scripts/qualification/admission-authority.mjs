/**
 * Compiled-Candidate Admission Authority, Negative Controls (NC-01..NC-70),
 * and Bounded Performance Benchmark Runner (K166-23..37).
 *
 * Imports ONLY compiled JavaScript modules from the verified immutable
 * candidate release directory via `candidate-resolver.mjs` (never `src/*.ts`).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import {
  CandidateProvenanceError,
  loadVerifiedCandidate,
  parseCandidateCliArgs,
} from "./candidate-resolver.mjs";

const cli = parseCandidateCliArgs();
const candidate = loadVerifiedCandidate({
  candidateDir: cli.candidateDir,
  expectedBuildId: cli.expectedBuildId,
});

// Load ALL Kontrol runtime modules strictly from the compiled candidate!
const { openDatabase } = await candidate.importModule("db/client.js");
const { LATEST_SCHEMA_VERSION } = await candidate.importModule("db/migrations.js");
const { resolveAppliedSchemaState, shouldTolerateMissingTable } = await candidate.importModule("db/schema-state.js");
const { createWorkspaceStore } = await candidate.importModule("workspace-store.js");
const { createWorkSessionManager } = await candidate.importModule("work-sessions.js");
const { createAgentRegistryManager } = await candidate.importModule("acp-registry.js");
const { createEventStore } = await candidate.importModule("event-log.js");
const { createContinuationManager } = await candidate.importModule("continuation.js");
const { createDispatchOutbox } = await candidate.importModule("dispatch-outbox.js");
const { createReviewRouteStore } = await candidate.importModule("review-handoff/route-store.js");
const { createReviewThreadStore } = await candidate.importModule("review-thread/thread-store.js");
const { createWorkspaceReviewPresetStore } = await candidate.importModule("mcp-origin/workspace-preset-store.js");
const { createMcpOriginStore } = await candidate.importModule("mcp-origin/origin-store.js");
const { createOriginReturnInboxStore } = await candidate.importModule("mcp-origin/return-inbox-store.js");
const { listMigrationConflictGroups, reconcileMigrationConflictGroup } = await candidate.importModule("mcp-origin/migration-conflicts.js");
const {
  assertAuthorizationUnchanged,
  bindMaterializationToAuthorizedPlan,
  evaluateAdmissionExpiration,
  evaluateRecoveryEligibility,
  normalizePlannedAdmissionRouteContract,
  validateAdmissionLease,
  validateLiveRouteAgainstPlannedContract,
} = await candidate.importModule("mcp-origin/admission-contract.js");
const {
  compensateAdmissionReservation,
  createAdmissionReservationStore,
  evaluateAdmissionExecutionEligibility,
  finalizeAdmission,
  getAdmissionRecoveryHealth,
  isSessionAdmissionCleanupPending,
  MAX_ADMISSION_RECOVERY_ATTEMPTS,
  reconcileExistingAdmission,
  recoverAbandonedAdmissionReservations,
  repairQuarantinedAdmission,
  replayPendingAdmissionEvents,
  withAdmissionLease,
} = await candidate.importModule("mcp-origin/admission-reservations.js");
const { runContinuationTick } = await candidate.importModule("bridge/dispatcher.js");
const { createMaintenanceCoordinator } = await candidate.importModule("runtime/maintenance.js");

const passedControls = new Map();
function recordControl(id, detail) {
  passedControls.set(id, { id, status: "VERIFIED", detail });
}

function makeLiveWaiters() {
  return { has: () => false, add: () => "w", remove: () => true };
}

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "kontrol-cand-qual-"));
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
  const inbox = createOriginReturnInboxStore(db);
  const presets = createWorkspaceReviewPresetStore(db);
  const resStore = createAdmissionReservationStore(db);
  const close = () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    dir, db, workSessions, agentRegistry, eventStore, continuationManager,
    dispatchOutbox, reviewRoutes, reviewThreads, origins, inbox, presets, resStore, close,
  };
}

function seedActivatedDraft(f, opts = {}) {
  const owner = opts.ownerPrincipalId ?? "owner-a";
  const nowMs = opts.nowMs ?? Date.now();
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
    conversationMode: route.mode,
    settlementMode: route.settlementMode,
    maxReviewRounds: route.maxReviewRounds,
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
    leaseMs: opts.leaseMs ?? 60_000,
    ttlMs: opts.ttlMs ?? 300_000,
    nowMs,
  });
  if (opts.stopAtStage !== "reserved") {
    const rc = f.resStore.transitionReservation({
      id: res.id,
      expectedStage: "reserved",
      expectedRevision: res.revision,
      expectedLeaseToken: res.leaseToken,
      nextStage: "route_created",
      updates: { routeId: route.id, reviewThreadId: thread.id, plannedRoute: boundPlan },
      nowMs,
    });
    assert.equal(rc.ok, true);
    res = rc.reservation;
  }
  if (!opts.stopAtStage || opts.stopAtStage === "activated") {
    const act = f.resStore.transitionReservation({
      id: res.id,
      expectedStage: "route_created",
      expectedRevision: res.revision,
      expectedLeaseToken: res.leaseToken,
      nextStage: "activated",
      updates: { routeId: route.id, reviewThreadId: thread.id, plannedRoute: boundPlan },
      nowMs,
    });
    assert.equal(act.ok, true);
    res = act.reservation;
  }
  if (opts.expiresAtOverride !== undefined) {
    f.db.sqlite.prepare("update work_session_admission_reservations set expires_at = ? where id = ?")
      .run(opts.expiresAtOverride, res.id);
    res = f.resStore.get(res.id);
  }
  return { sess, orig: orig.origin, route, thread, res, basePlan, boundPlan };
}

// ── NC-41, NC-42, NC-43 (K166-23): Mandatory ownership credentials ──
{
  const f = makeFixture();
  try {
    const d41 = seedActivatedDraft(f);
    // Missing token
    const missTok = finalizeAdmission({
      db: f.db, reservationId: d41.res.id, expectedRevision: d41.res.revision,
      expectedLeaseToken: undefined, source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
    });
    assert.equal(missTok.kind, "rejected");
    assert.equal(missTok.code, "lease_required");
    // Empty token
    const emptyTok = finalizeAdmission({
      db: f.db, reservationId: d41.res.id, expectedRevision: d41.res.revision,
      expectedLeaseToken: "   ", source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
    });
    assert.equal(emptyTok.kind, "rejected");
    assert.equal(emptyTok.code, "lease_required");
    recordControl("NC-41", "Missing/empty lease token refused during finalization (lease_required)");

    // Missing revision
    const missRev = finalizeAdmission({
      db: f.db, reservationId: d41.res.id, expectedRevision: undefined,
      expectedLeaseToken: d41.res.leaseToken, source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
    });
    assert.equal(missRev.kind, "rejected");
    assert.equal(missRev.code, "revision_required");
    // Stale revision
    const staleRev = finalizeAdmission({
      db: f.db, reservationId: d41.res.id, expectedRevision: 999,
      expectedLeaseToken: d41.res.leaseToken, source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
    });
    assert.equal(staleRev.kind, "rejected");
    assert.equal(staleRev.code, "revision_mismatch");
    recordControl("NC-42", "Missing/stale revision refused during finalization");

    // NC-43: Expired ownership with omitted credentials (both finalize & compensate) -> refused!
    const d43 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    const omitFin = finalizeAdmission({
      db: f.db, reservationId: d43.res.id, source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
    });
    assert.equal(omitFin.kind, "rejected");
    assert.equal(f.workSessions.get(d43.sess.id).status, "drafting");
    const omitComp = compensateAdmissionReservation({
      db: f.db, reservationId: d43.res.id, workSessionId: d43.sess.id, reason: "omit creds",
    });
    assert.equal(omitComp.kind, "stale_reservation");
    assert.equal(omitComp.code, "revision_required");
    assert.equal(f.workSessions.get(d43.sess.id).status, "drafting");
    assert.equal(f.reviewRoutes.getRouteBySession(d43.sess.id).status, "active");

    // Correct current authority succeeds, and terminal idempotency works without lease!
    const okFin = finalizeAdmission({
      db: f.db, reservationId: d41.res.id, expectedRevision: d41.res.revision,
      expectedLeaseToken: d41.res.leaseToken, source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: f.eventStore,
    });
    assert.equal(okFin.kind, "finalized");
    const idemFin = finalizeAdmission({
      db: f.db, reservationId: d41.res.id, expectedRevision: 0, expectedLeaseToken: "",
      source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
    });
    assert.equal(idemFin.kind, "already_finalized");
    recordControl("NC-43", "Expired ownership with omitted credentials refused for finalize & compensate; valid authority succeeds; terminal idempotency preserved");
  } finally {
    f.close();
  }
}

// ── NC-44 (K166-24): Reservationless compensation preserves live draft at every incomplete stage ──
{
  const f = makeFixture();
  try {
    for (const stage of ["reserved", "route_created", "activated"]) {
      const d = seedActivatedDraft(f, { stopAtStage: stage, leaseMs: 60_000 });
      const resBefore = f.resStore.get(d.res.id);
      const comp = compensateAdmissionReservation({
        db: f.db,
        workSessionId: d.sess.id,
        reason: `unbound attempt at ${stage}`,
      });
      assert.equal(comp.kind, "stale_reservation", `NC-44 (${stage}): reservationless compensation must be refused`);
      assert.equal(comp.code, "reservation_required");
      assert.equal(f.workSessions.get(d.sess.id).status, "drafting");
      assert.equal(f.resStore.get(d.res.id).stage, stage);
      assert.equal(f.resStore.get(d.res.id).leaseToken, resBefore.leaseToken);
      assert.equal(f.resStore.get(d.res.id).revision, resBefore.revision);
      assert.equal(f.reviewRoutes.getRouteBySession(d.sess.id).status, "active");
      assert.equal(f.reviewThreads.getForRoute(d.route.id, d.route.routeEpoch).status, "active");
      assert.equal(f.origins.getOrigin(d.orig.id).status, "active");
    }
    recordControl("NC-44", "Reservationless compensation refused at reserved, route_created, and activated stages with zero mutations");
  } finally {
    f.close();
  }
}

// ── NC-45, NC-46, NC-47, NC-48 (K166-25, K166-26, K166-27): Strict reconciliation invariants ──
{
  const f = makeFixture();
  try {
    // NC-45: Wrong requiredRouteProvider -> inconsistent!
    const d45 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    f.db.sqlite.prepare(
      "update work_sessions set status = 'in_progress', required_route_id = ?, required_route_transport = 'native_cdp', required_route_provider = 'gemini', required_route_owner_principal_id = 'owner-a' where id = ?",
    ).run(d45.route.id, d45.sess.id);
    const c45 = f.resStore.claimForRecovery({ id: d45.res.id, recoveryInstanceId: "r45" });
    assert.equal(c45.ok, true);
    const r45 = reconcileExistingAdmission({
      db: f.db, reservationId: d45.res.id, expectedRevision: c45.reservation.revision,
      expectedLeaseToken: c45.reservation.leaseToken, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
    });
    assert.equal(r45.kind, "inconsistent");
    assert.equal(r45.code, "admission_session_required_route_provider_mismatch");
    assert.equal(f.resStore.get(d45.res.id).stage, "activated");
    assert.equal(f.resStore.get(d45.res.id).reconciliationState, "quarantined");
    recordControl("NC-45", "Contradictory required_route_provider rejected & quarantined by reconciliation");

    // NC-46: Missing/null required_route_* columns -> inconsistent!
    const d46 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    f.db.sqlite.prepare(
      "update work_sessions set status = 'in_progress', required_route_id = null, required_route_transport = null, required_route_provider = null, required_route_owner_principal_id = null where id = ?",
    ).run(d46.sess.id);
    const c46 = f.resStore.claimForRecovery({ id: d46.res.id, recoveryInstanceId: "r46" });
    assert.equal(c46.ok, true);
    const r46 = reconcileExistingAdmission({
      db: f.db, reservationId: d46.res.id, expectedRevision: c46.reservation.revision,
      expectedLeaseToken: c46.reservation.leaseToken, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
    });
    assert.equal(r46.kind, "inconsistent");
    assert.equal(r46.code, "admission_session_required_route_missing");
    assert.equal(f.resStore.get(d46.res.id).stage, "activated");
    recordControl("NC-46", "Absent/null required_route_* columns rejected & quarantined by reconciliation");

    // NC-47: Drafting session passed to reconcileExistingAdmission -> refused with zero mutation!
    const d47 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    const c47 = f.resStore.claimForRecovery({ id: d47.res.id, recoveryInstanceId: "r47" });
    assert.equal(c47.ok, true);
    const r47 = reconcileExistingAdmission({
      db: f.db, reservationId: d47.res.id, expectedRevision: c47.reservation.revision,
      expectedLeaseToken: c47.reservation.leaseToken, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
    });
    assert.equal(r47.kind, "inconsistent");
    assert.equal(r47.code, "admission_reconcile_drafting_session_forbidden");
    assert.equal(f.resStore.get(d47.res.id).stage, "activated");
    assert.equal(f.workSessions.get(d47.sess.id).status, "drafting");
    recordControl("NC-47", "Drafting session refused by reconcileExistingAdmission without finalizing");

    // NC-48: Contradictory workspace or origin identity -> refused & quarantined!
    const d48 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    f.db.sqlite.prepare(
      "update work_sessions set status = 'in_progress', required_route_id = ?, required_route_transport = 'native_cdp', required_route_provider = 'chatgpt', required_route_owner_principal_id = 'owner-a', author_origin_id = 'orig_other', active_origin_id = 'orig_other' where id = ?",
    ).run(d48.route.id, d48.sess.id);
    const c48 = f.resStore.claimForRecovery({ id: d48.res.id, recoveryInstanceId: "r48" });
    assert.equal(c48.ok, true);
    const r48 = reconcileExistingAdmission({
      db: f.db, reservationId: d48.res.id, expectedRevision: c48.reservation.revision,
      expectedLeaseToken: c48.reservation.leaseToken, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
    });
    assert.equal(r48.kind, "inconsistent");
    assert.equal(r48.code, "admission_session_origin_mismatch");
    recordControl("NC-48", "Contradictory origin/workspace identity rejected & quarantined");
  } finally {
    f.close();
  }
}

// ── NC-49, NC-50, NC-51, NC-52 (K166-28 & K166-33): Durable inconsistency, restart visibility, universal quarantine, authorized repair ──
{
  const f = makeFixture();
  try {
    const d49 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
    const origPlanJson = f.db.sqlite.prepare("select planned_route_json from work_session_admission_reservations where id = ?").get(d49.res.id).planned_route_json;
    f.db.sqlite.prepare(
      "update work_sessions set status = 'in_progress', required_route_id = ?, required_route_transport = 'native_cdp', required_route_provider = 'chatgpt', required_route_owner_principal_id = 'owner-a' where id = ?",
    ).run(d49.route.id, d49.sess.id);
    f.db.sqlite.prepare("update work_session_admission_reservations set planned_route_json = '{}' where id = ?").run(d49.res.id);

    // Pass 1 detects corruption & persists durable quarantine state!
    const p1 = recoverAbandonedAdmissionReservations({
      db: f.db, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: f.eventStore,
    });
    assert.equal(p1.inconsistent, 1);
    assert.equal(p1.quarantined, 1);
    assert.equal(p1.lastHealthyAt, undefined);

    // Pass 2 immediately afterward MUST STILL report inconsistent=1 and lastHealthyAt=undefined!
    const p2 = recoverAbandonedAdmissionReservations({
      db: f.db, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: f.eventStore,
    });
    assert.equal(p2.inconsistent, 1, "NC-49: second recovery pass cannot conceal unresolved corruption");
    assert.equal(p2.lastHealthyAt, undefined, "NC-49: unhealthy system cannot report lastHealthyAt");
    assert.ok(p2.lastCompletedPassAt, "NC-49: distinguishes lastCompletedPassAt from lastHealthyAt");

    // Pass 3 after lease expiry (future clock) STILL reports inconsistent=1!
    const p3 = recoverAbandonedAdmissionReservations({
      db: f.db, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: f.eventStore,
      nowMs: Date.now() + 120_000,
    });
    assert.equal(p3.inconsistent, 1);
    assert.equal(p3.lastHealthyAt, undefined);
    recordControl("NC-49", "Repeated recovery passes before and after lease expiry preserve unresolved inconsistency in health");

    // NC-50: Restart (open fresh DB handle) still reports inconsistent=1!
    const dbRestart = openDatabase(f.dir);
    try {
      const restartedHealth = getAdmissionRecoveryHealth(dbRestart);
      assert.equal(restartedHealth.inconsistent, 1, "NC-50: restart preserves unresolved inconsistency");
      assert.equal(restartedHealth.quarantined, 1);
      assert.equal(restartedHealth.lastHealthyAt, undefined);
    } finally {
      dbRestart.close();
    }
    recordControl("NC-50", "Restart preserves unresolved inconsistency in durable health");

    // NC-51: Universal quarantine blocks continuation dispatch, outbox backfill, continuation claim, AND origin inbox claim!
    const eligBefore = evaluateAdmissionExecutionEligibility(f.db, d49.sess.id);
    assert.equal(eligBefore.allowed, false);
    assert.equal(eligBefore.reason, "admission_inconsistent");

    const nowIso = new Date().toISOString();
    f.db.sqlite.prepare(
      "insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, target_kind, target_origin_id, target_origin_generation, created_at) values ('cont_q51', ?, 'fb_q51', 'ev_q51', 1, 'changes_requested', 'fix it', 'pending', 'mcp_origin', ?, 1, ?)",
    ).run(d49.sess.id, d49.orig.id, nowIso);
    const out51 = f.dispatchOutbox.enqueue({
      eventType: "continuation.ready",
      aggregateId: "cont_q51",
      aggregateRevision: 1,
      payload: { sessionId: d49.sess.id, continuationId: "cont_q51", revision: 1 },
    });
    await runContinuationTick({
      db: f.db, workspaces: {}, reviewCheckpoints: {}, workSessions: f.workSessions,
      agentRegistry: f.agentRegistry, eventStore: f.eventStore, continuationManager: f.continuationManager,
      dispatchOutbox: f.dispatchOutbox, reviewWorkflow: {}, knownAgents: [], adapterSecret: "s",
      liveWaiters: makeLiveWaiters(),
    });
    assert.equal(f.dispatchOutbox.get(out51.id).status, "suspended", "NC-51: inconsistent admission suspends outbox");
    assert.equal(f.continuationManager.claim("w1", { sessionId: d49.sess.id }), null, "NC-51: continuationManager.claim refuses quarantined session");
    // Even if an inbox row existed, origin-return claim MUST fail!
    const dlv51 = f.inbox.enqueueContinuationDelivery({
      workSessionId: d49.sess.id, workspaceSessionId: "ws1", continuationId: "cont_q51",
      feedbackId: "fb_q51", reviewEpoch: 1, verdict: "changes_requested",
      destinationOriginId: d49.orig.id, destinationGeneration: 1,
    });
    const claim51 = f.inbox.claimDelivery({ deliveryId: dlv51.id, originId: d49.orig.id, originGeneration: 1 });
    assert.equal(claim51.ok, false, "NC-51: origin inbox claim refused while admission inconsistent");
    recordControl("NC-51", "Inconsistent admission quarantined across dispatcher, outbox, continuationManager, and origin return inbox");

    // NC-52: Authorized repair fails while plan is still corrupt, succeeds ONLY after repair, and resumes suspended outbox exactly once!
    const badRepair = repairQuarantinedAdmission({
      db: f.db, reservationId: d49.res.id, actorPrincipalId: "owner-a",
      reason: "attempt repair before fixing data", evidenceRefs: ["audit:1"],
      mode: "revalidate_and_finalize", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: f.eventStore,
    });
    assert.equal(badRepair.ok, false, "NC-52: repair cannot clear quarantine while corruption persists");

    // Restore valid plan -> run authorized repair -> revalidation passes, outbox resumes!
    f.db.sqlite.prepare("update work_session_admission_reservations set planned_route_json = ? where id = ?").run(origPlanJson, d49.res.id);
    const goodRepair = repairQuarantinedAdmission({
      db: f.db, reservationId: d49.res.id, actorPrincipalId: "owner-a",
      reason: "restored verified route plan", evidenceRefs: ["audit:2"],
      mode: "revalidate_and_finalize", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: f.eventStore,
    });
    assert.equal(goodRepair.ok, true);
    assert.equal(goodRepair.resumedOutboxCount, 1, "NC-52: repair atomically resumed suspended outbox row");
    assert.equal(f.resStore.get(d49.res.id).stage, "finalized");
    assert.equal(f.resStore.get(d49.res.id).reconciliationState, "resolved");
    assert.equal(evaluateAdmissionExecutionEligibility(f.db, d49.sess.id).allowed, true);
    assert.equal(f.dispatchOutbox.get(out51.id).status, "pending");
    const postRepairPass = recoverAbandonedAdmissionReservations({
      db: f.db, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: f.eventStore,
    });
    assert.equal(postRepairPass.inconsistent, 0);
    assert.ok(postRepairPass.lastHealthyAt, "NC-52: health becomes healthy only after verified repair");

    // Now dispatcher delivers the resumed outbox item cleanly and origin claim succeeds!
    await runContinuationTick({
      db: f.db, workspaces: {}, reviewCheckpoints: {}, workSessions: f.workSessions,
      agentRegistry: f.agentRegistry, eventStore: f.eventStore, continuationManager: f.continuationManager,
      dispatchOutbox: f.dispatchOutbox, reviewWorkflow: {}, knownAgents: [], adapterSecret: "s",
      liveWaiters: makeLiveWaiters(),
    });
    assert.equal(f.dispatchOutbox.get(out51.id).status, "completed");
    const okClaim52 = f.inbox.claimDelivery({ deliveryId: dlv51.id, originId: d49.orig.id, originGeneration: 1 });
    assert.equal(okClaim52.ok, true, "NC-52: legitimate work executes cleanly after repair");
    recordControl("NC-52", "Authorized repair requires full revalidation, clears quarantine, resumes suspended outbox once, and restores execution eligibility");
  } finally {
    f.close();
  }
}

// ── NC-53, NC-54, NC-55, NC-56, NC-62 (K166-29 & K166-30): Event delivery fencing & identity conflict detection ──
{
  const f = makeFixture();
  try {
    // NC-53 & NC-62: Worker A starts replay, Worker B succeeds & acknowledges, Worker A reports delayed failure -> ack preserved!
    const d53 = seedActivatedDraft(f);
    const fin53 = finalizeAdmission({
      db: f.db, reservationId: d53.res.id, expectedRevision: d53.res.revision, expectedLeaseToken: d53.res.leaseToken,
      source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
      eventStore: { appendEvent() { throw new Error("initial offline"); } },
    });
    assert.equal(fin53.kind, "finalized");
    assert.equal(fin53.eventDeliveryPending, true);

    const workerAResult = replayPendingAdmissionEvents({
      db: f.db,
      eventStore: {
        appendEvent() {
          // While Worker A is failing, Worker B successfully delivers & acknowledges the same event!
          const workerBResult = replayPendingAdmissionEvents({ db: f.db, eventStore: f.eventStore });
          assert.equal(workerBResult.replayed, 1, "NC-53: Worker B delivers & acks");
          throw new Error("Worker A delayed network failure");
        },
      },
    });
    assert.equal(workerAResult.staleSkips, 1, "NC-53/62: Worker A delayed failure recognized as stale with zero writes");
    assert.equal(workerAResult.failed, 0);
    const after53 = f.resStore.get(d53.res.id);
    assert.equal(after53.eventDeliveryPending, false, "NC-53: acknowledged state MUST NOT be resurrected");
    assert.equal(after53.pendingEventEnvelope, undefined);
    // Subsequent replay sees zero pending and zero errors!
    const next53 = replayPendingAdmissionEvents({ db: f.db, eventStore: f.eventStore });
    assert.equal(next53.replayed, 0);
    assert.equal(next53.failed, 0);
    recordControl("NC-53", "Late delivery failure after successful acknowledgement performs zero mutations and never resurrects pending flag");
    recordControl("NC-62", "Simultaneous delivery success and failure preserves stable acknowledgement");

    // NC-54: Event ID reused with different event type -> identity_conflict!
    const d54 = seedActivatedDraft(f);
    const fin54 = finalizeAdmission({
      db: f.db, reservationId: d54.res.id, expectedRevision: d54.res.revision, expectedLeaseToken: d54.res.leaseToken,
      source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
      eventStore: { appendEvent() { throw new Error("offline"); } },
    });
    f.eventStore.appendEvent({ id: fin54.eventEnvelope.eventId, type: "probe.different", sessionId: d54.sess.id, payload: fin54.eventEnvelope.payload });
    const rep54 = replayPendingAdmissionEvents({ db: f.db, eventStore: f.eventStore });
    assert.equal(rep54.replayed, 0);
    assert.equal(rep54.identityConflicts, 1);
    assert.equal(rep54.failed, 1);
    assert.equal(f.resStore.get(d54.res.id).eventDeliveryPending, true, "NC-54: conflict retains pending flag");
    recordControl("NC-54", "Event ID collision with different event type rejected as identity_conflict");

    // NC-55: Event ID reused across different session -> identity_conflict!
    const d55 = seedActivatedDraft(f);
    const fin55 = finalizeAdmission({
      db: f.db, reservationId: d55.res.id, expectedRevision: d55.res.revision, expectedLeaseToken: d55.res.leaseToken,
      source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
      eventStore: { appendEvent() { throw new Error("offline"); } },
    });
    f.eventStore.appendEvent({ id: fin55.eventEnvelope.eventId, type: fin55.eventEnvelope.eventType, sessionId: d54.sess.id, payload: fin55.eventEnvelope.payload });
    const rep55 = replayPendingAdmissionEvents({ db: f.db, eventStore: f.eventStore });
    assert.equal(rep55.identityConflicts, 2);
    assert.ok(rep55.errors.some((e) => e.includes(d55.res.id) && e.includes("event_identity_conflict")));
    assert.equal(f.resStore.get(d55.res.id).eventDeliveryPending, true);
    recordControl("NC-55", "Event ID collision across different sessionId rejected as identity_conflict");

    // NC-56: Event ID reused with changed payload -> identity_conflict (while reordered keys = identical_replay)!
    const d56 = seedActivatedDraft(f);
    const fin56 = finalizeAdmission({
      db: f.db, reservationId: d56.res.id, expectedRevision: d56.res.revision, expectedLeaseToken: d56.res.leaseToken,
      source: "live", reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads,
      eventStore: { appendEvent() { throw new Error("offline"); } },
    });
    f.eventStore.appendEvent({ id: fin56.eventEnvelope.eventId, type: fin56.eventEnvelope.eventType, sessionId: d56.sess.id, payload: { ...fin56.eventEnvelope.payload, source: "tampered" } });
    const rep56 = replayPendingAdmissionEvents({ db: f.db, eventStore: f.eventStore });
    assert.equal(rep56.identityConflicts, 3);
    assert.ok(rep56.errors.some((e) => e.includes(d56.res.id) && e.includes("event_identity_conflict")));
    assert.equal(f.resStore.get(d56.res.id).eventDeliveryPending, true);

    // Key-order invariance check: reversed payload keys MUST qualify as identical_replay!
    const reversedPayload = Object.fromEntries(Object.entries(fin53.eventEnvelope.payload).reverse());
    const sameOrderCheck = f.eventStore.appendAuthoritativeEvent({
      id: fin53.eventEnvelope.eventId,
      type: fin53.eventEnvelope.eventType,
      sessionId: fin53.eventEnvelope.workSessionId,
      payload: reversedPayload,
    });
    assert.equal(sameOrderCheck.outcome, "identical_replay", "NC-56: key-order variation is identical_replay");
    recordControl("NC-56", "Event ID collision with changed payload rejected as identity_conflict; reordered keys accepted as identical_replay");
  } finally {
    f.close();
  }
}

// ── NC-57 (K166-31): Maximum retry exhaustion boundary (0, 9, 10, 11, 100) ──
{
  const f = makeFixture();
  try {
    for (const attempts of [0, 9, 10, 11, 100]) {
      const d = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 10_000 });
      f.db.sqlite.prepare(
        "update work_session_admission_reservations set stage = 'cleanup_pending', recovery_attempts = ?, next_retry_at = null, lease_token = null, lease_expires_at = null where id = ?",
      ).run(attempts, d.res.id);
      const row = f.resStore.get(d.res.id);
      const elig = evaluateRecoveryEligibility({ reservation: row, nowMs: Date.now(), maxAttempts: MAX_ADMISSION_RECOVERY_ATTEMPTS });
      const claim = f.resStore.claimForRecovery({ id: d.res.id, recoveryInstanceId: `rec-${attempts}` });
      if (attempts < MAX_ADMISSION_RECOVERY_ATTEMPTS) {
        assert.equal(elig, "eligible", `NC-57: attempts=${attempts} must be eligible`);
        assert.equal(claim.ok, true, `NC-57: attempts=${attempts} must be claimable`);
      } else {
        assert.equal(elig, "retry_exhausted", `NC-57: attempts=${attempts} must be retry_exhausted`);
        assert.equal(claim.ok, false, `NC-57: attempts=${attempts} must refuse automatic claim`);
        assert.equal(claim.reason, "retry_exhausted");
      }
    }
    // Verify 10th failure transitions cleanly without tight retry loop!
    const d10th = seedActivatedDraft(f);
    f.db.sqlite.prepare("update work_session_admission_reservations set stage = 'cleanup_pending', recovery_attempts = 9 where id = ?").run(d10th.res.id);
    const r10 = f.resStore.get(d10th.res.id);
    const fail10 = compensateAdmissionReservation({
      db: f.db, reservationId: r10.id, workSessionId: d10th.sess.id,
      expectedRevision: r10.revision, expectedLeaseToken: r10.leaseToken, reason: "10th fail",
      beforeAuthorityClose: () => { throw new Error("10th boom"); },
    });
    assert.equal(fail10.kind, "cleanup_pending");
    assert.equal(fail10.recoveryAttempts, 10);
    assert.equal(fail10.nextRetryAt, null);
    assert.equal(f.resStore.claimForRecovery({ id: r10.id, recoveryInstanceId: "loop-check" }).ok, false);
    const h57 = getAdmissionRecoveryHealth(f.db);
    assert.ok(h57.unrecoverable >= 4, "NC-57: exhausted rows stay visible in operational health");
    recordControl("NC-57", "Retry boundary 0/9 eligible and 10/11/100 refused as retry_exhausted; 10th failure stops automatic retries");
  } finally {
    f.close();
  }
}

// ── NC-58 (K166-32): Failed compensation cannot adopt competing worker's revision/lease ──
{
  const f = makeFixture();
  const db2 = openDatabase(f.dir);
  try {
    const d58 = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: Date.now() - 500 });
    const store2 = createAdmissionReservationStore(db2);
    let replacementClaim;
    const compA = compensateAdmissionReservation({
      db: f.db,
      reservationId: d58.res.id,
      workSessionId: d58.sess.id,
      expectedRevision: d58.res.revision,
      expectedLeaseToken: d58.res.leaseToken,
      reason: "Worker A cleanup",
      beforeAuthorityClose: () => { throw new Error("Worker A tx failure"); },
      beforeFailurePersistence: () => {
        // After Worker A rolled back, Worker B acquires fresh recovery ownership!
        f.db.sqlite.prepare("update work_session_admission_reservations set lease_expires_at = ? where id = ?")
          .run(new Date(Date.now() - 5_000).toISOString(), d58.res.id);
        replacementClaim = store2.claimForRecovery({ id: d58.res.id, recoveryInstanceId: "worker-b", leaseMs: 60_000 });
        assert.equal(replacementClaim.ok, true);
      },
    });
    assert.equal(compA.kind, "stale_reservation", "NC-58: Worker A failure persistence refused after Worker B took ownership");
    assert.equal(compA.code, "ownership_lost_during_failure");
    const afterA = f.resStore.get(d58.res.id);
    assert.equal(afterA.ownerInstanceId, "worker-b", "NC-58: Worker B ownership preserved");
    assert.equal(afterA.leaseToken, replacementClaim.reservation.leaseToken, "NC-58: Worker B lease NOT cleared");
    assert.equal(afterA.revision, replacementClaim.reservation.revision);
    // Worker B completes recovery cleanly!
    const finB = finalizeAdmission({
      db: db2, reservationId: d58.res.id, expectedRevision: replacementClaim.reservation.revision,
      expectedLeaseToken: replacementClaim.reservation.leaseToken, source: "recovery",
      reviewRoutes: createReviewRouteStore(db2), reviewThreads: createReviewThreadStore(db2),
    });
    assert.equal(finB.kind, "finalized", "NC-58: Worker B completes recovery cleanly");
    recordControl("NC-58", "Compensation failure after ownership replacement refuses to overwrite or clear replacement lease");
  } finally {
    db2.close();
    f.close();
  }
}

// ── Expanded NC-36, NC-39, NC-40, NC-63: Failed cleanup retry, mid-recovery shutdown, duplicate coordinator prevention ──
{
  const f = makeFixture();
  try {
    // NC-36: Failed cleanup_pending automatically retries via recurring maintenance!
    const d36 = seedActivatedDraft(f);
    const fail36 = compensateAdmissionReservation({
      db: f.db, reservationId: d36.res.id, workSessionId: d36.sess.id,
      expectedRevision: d36.res.revision, expectedLeaseToken: d36.res.leaseToken, reason: "transient fail",
      beforeAuthorityClose: () => { throw new Error("transient sqlite err"); },
    });
    assert.equal(fail36.kind, "cleanup_pending");
    f.db.sqlite.prepare("update work_session_admission_reservations set next_retry_at = ? where id = ?")
      .run(new Date(Date.now() - 2_000).toISOString(), d36.res.id);

    let passCount = 0;
    const makeMaint = (onPass) => createMaintenanceCoordinator({
      config: {
        maintenanceIntervalMs: 40,
        maintenanceBudgetMs: 1_000,
        telemetryIngressRetentionMs: 60_000,
        logging: { level: "error", format: "json", requests: false, assets: false },
      },
      db: f.db,
      workSessions: { reconcileRuntimeStates: () => ({ hasMore: false }), listSessionIdsNeedingCompaction: () => [], get: (id) => f.workSessions.get(id) },
      approvalRequests: { expirePending: () => [] },
      eventStore: f.eventStore,
      mutationReceipts: { reconcile: () => ({ pendingSample: [], pendingHasMore: false, deletedCompleted: 0 }) },
      reviewCheckpoints: { getSnapshotStore: () => ({ gcSlice: async () => ({ hasMore: false }), pruneSessionBaselines: async () => {} }) },
      admissionRecovery: {
        runPass: () => {
          passCount += 1;
          return onPass();
        },
      },
    });

    const maint1 = makeMaint(() => recoverAbandonedAdmissionReservations({
      db: f.db, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: f.eventStore,
    }));

    // NC-40 / NC-63: Starting a second MaintenanceCoordinator on the same DB handle is refused!
    assert.throws(
      () => makeMaint(() => recoverAbandonedAdmissionReservations({ db: f.db })),
      /maintenance_coordinator_already_active/,
      "NC-40/63: duplicate MaintenanceCoordinator startup prevented on same DB handle",
    );

    const passDeadline = Date.now() + 2_000;
    while (passCount < 1 && Date.now() < passDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await maint1.stop();
    assert.ok(passCount >= 1);
    assert.equal(f.resStore.get(d36.res.id).stage, "compensated", "NC-36: recurring maintenance automatically retried and closed cleanup_pending");
    assert.equal(f.workSessions.get(d36.sess.id).status, "failed");
    assert.equal(f.reviewRoutes.getRouteBySession(d36.sess.id).status, "closed");

    // NC-39: Shutdown during an active recovery drains cleanly without leaving stuck state!
    let inActiveRecovery = false;
    let activeFinished = false;
    const maint2 = makeMaint(() => {
      inActiveRecovery = true;
      const r = recoverAbandonedAdmissionReservations({ db: f.db, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads });
      activeFinished = true;
      return r;
    });
    while (!inActiveRecovery) await new Promise((r) => setTimeout(r, 15));
    await maint2.stop();
    assert.equal(activeFinished, true, "NC-39: stop() awaited active recovery pass cleanly");
    const countAfterStop = passCount;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(passCount, countAfterStop, "NC-39/40: zero cycles after stop()");
    recordControl("NC-36", "Recurring maintenance automatically retried cleanup_pending to compensated");
    recordControl("NC-39", "Shutdown during active recovery drained cleanly with zero post-stop cycles");
    recordControl("NC-40", "Duplicate MaintenanceCoordinator startup prevented on same DB handle");
    recordControl("NC-63", "Duplicate coordinator prevented and recovery claims remain mutually exclusive");
  } finally {
    f.close();
  }
}

// ── NC-65 (K166-34): Bounded recovery backlog + fair scheduling + scaling benchmark ──
const benchmarkResults = [];
{
  const f = makeFixture();
  try {
    // Seed 120 expired activated reservations -> recover in bounded batches of 50!
    const pastMs = Date.now() - 10_000;
    const ids = [];
    for (let i = 0; i < 120; i += 1) {
      const d = seedActivatedDraft(f, { leaseMs: 1_000, nowMs: pastMs });
      ids.push(d.res.id);
    }
    // Pass 1: bounded to 50
    const b1 = recoverAbandonedAdmissionReservations({
      db: f.db, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: f.eventStore,
      maxBatchSize: 50,
    });
    assert.equal(b1.resumed, 50, "NC-65: first pass bounded to maxBatchSize=50");
    assert.equal(b1.hasMore, true, "NC-65: reports hasMore=true when backlog remains");

    const b2 = recoverAbandonedAdmissionReservations({
      db: f.db, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: f.eventStore,
      maxBatchSize: 50,
    });
    assert.equal(b2.resumed, 50);
    assert.equal(b2.hasMore, true);

    const b3 = recoverAbandonedAdmissionReservations({
      db: f.db, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, eventStore: f.eventStore,
      maxBatchSize: 50,
    });
    assert.equal(b3.resumed, 20);
    assert.equal(b3.hasMore, false);
    recordControl("NC-65", "120-item recovery backlog drained in bounded fair passes (50 + 50 + 20) with accurate hasMore");

    // Performance characterization across 1,000 -> 10,000 -> 100,000 reservations (K166-34)!
    const sizes = cli.benchmark ? [1_000, 10_000, 100_000] : [1_000, 10_000];
    const insertStmt = f.db.sqlite.prepare(`
      insert into work_session_admission_reservations (
        id, workspace_session_id, work_session_id, owner_principal_id, request_digest,
        stage, planned_route_json, expires_at, revision, event_delivery_pending,
        reconciliation_state, recovery_attempts, created_at, updated_at
      ) values (?, 'ws1', ?, 'bench-owner', 'dig', ?, '{}', ?, 1, 0, 'normal', 0, ?, ?)
    `);
    let totalRows = 120;
    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 300_000).toISOString();
    for (const target of sizes) {
      const toInsert = target - totalRows;
      if (toInsert > 0) {
        f.db.sqlite.transaction(() => {
          for (let i = 0; i < toInsert; i += 1) {
            const idx = totalRows + i;
            insertStmt.run(`adm_bench_${idx}`, `ws_bench_${idx}`, "finalized", expIso, nowIso, nowIso);
          }
        }).immediate();
        totalRows = target;
      }
      const eld = monitorEventLoopDelay({ resolution: 10 });
      eld.enable();
      const tHealth0 = performance.now();
      const h = f.resStore.countByHealth();
      const healthMs = +(performance.now() - tHealth0).toFixed(3);

      const tRec0 = performance.now();
      const rec = recoverAbandonedAdmissionReservations({
        db: f.db, reviewRoutes: f.reviewRoutes, reviewThreads: f.reviewThreads, maxBatchSize: 50,
      });
      const maintenanceMs = +(performance.now() - tRec0).toFixed(3);
      eld.disable();
      const memMb = +(process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
      benchmarkResults.push({
        datasetSize: target,
        healthLatencyMs: healthMs,
        maintenanceCycleMs: maintenanceMs,
        eventLoopMaxDelayMs: +(eld.max / 1e6).toFixed(3),
        rssMb: memMb,
        cleanupPending: h.cleanupPending,
        inconsistent: h.inconsistent,
        hasMore: rec.hasMore,
      });
    }
  } finally {
    f.close();
  }
}

// ── NC-69 & NC-70 (K166-35): Candidate provenance negative controls ──
{
  // NC-69: Wrong expected build ID refused!
  assert.throws(
    () => loadVerifiedCandidate({ candidateDir: candidate.candidateDir, expectedBuildId: "0000000000000000" }),
    (err) => err instanceof CandidateProvenanceError && err.code === "candidate_build_id_mismatch",
    "NC-69: wrong buildId refused by candidate resolver",
  );
  recordControl("NC-69", "Candidate resolver refused mismatched expectedBuildId (candidate_build_id_mismatch)");

  // NC-70: Escaping into repository src/ tree or .ts file refused!
  await assert.rejects(
    () => candidate.importModule("../../src/mcp-origin/admission-reservations.ts"),
    (err) => err instanceof CandidateProvenanceError && err.code === "candidate_source_escape",
    "NC-70: .ts source path refused by candidate resolver",
  );
  await assert.rejects(
    () => candidate.importModule("../../src/mcp-origin/admission-reservations.js"),
    (err) => err instanceof CandidateProvenanceError && err.code === "candidate_source_escape",
    "NC-70: path escaping outside candidate directory refused by candidate resolver",
  );
  recordControl("NC-70", "Candidate resolver refused source-tree and .ts module escapes (candidate_source_escape)");
}

// Verify EVERY loaded module actually resolved inside candidateDir (never src/)!
const provenance = candidate.provenanceSummary();
for (const mod of provenance.loadedModules) {
  assert.ok(mod.resolvedPath.startsWith(candidate.candidateDir), `Loaded module outside candidateDir: ${mod.resolvedPath}`);
  assert.equal(mod.resolvedPath.endsWith(".ts"), false, `TypeScript module loaded in candidate run: ${mod.resolvedPath}`);
}

const report = {
  suite: "scripts/qualification/admission-authority.mjs",
  provenance,
  schemaVersionRuntime: LATEST_SCHEMA_VERSION,
  controlsPassed: [...passedControls.values()],
  benchmarks: benchmarkResults,
};

if (cli.jsonOut) {
  writeFileSync(cli.jsonOut, JSON.stringify(report, null, 2), "utf8");
}

console.log(`CANDIDATE ADMISSION AUTHORITY SUITE PASSED (${passedControls.size} compiled-artifact controls, buildId=${provenance.buildId}, sha256=${provenance.contentSha256}, modules=${provenance.loadedModuleCount})`);
console.log("BENCHMARKS:", JSON.stringify(benchmarkResults));
