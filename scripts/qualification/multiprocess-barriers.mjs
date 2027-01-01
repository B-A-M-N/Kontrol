/**
 * Multi-process OS SIGKILL, Real SQLite Contention, and Cross-Process Concurrency
 * Qualification Suite (K166-35, K166-37, NC-21, NC-33, NC-34, NC-58..NC-64).
 *
 * Imports ONLY compiled JavaScript from the verified immutable candidate directory
 * via `candidate-resolver.mjs` — NEVER uses `tsx` and NEVER imports `src/*.ts`.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadVerifiedCandidate, parseCandidateCliArgs } from "./candidate-resolver.mjs";

const SELF_PATH = fileURLToPath(import.meta.url);
const isChild = process.argv[2] === "--child";

function waitForFile(filePath, timeoutMs = 15_000) {
  return new Promise((resolvePromise, reject) => {
    const start = Date.now();
    const tick = () => {
      if (existsSync(filePath)) return resolvePromise();
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timed out waiting for barrier file ${filePath}`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

function waitForFileSync(filePath, timeoutMs = 15_000) {
  const start = Date.now();
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  while (!existsSync(filePath)) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out synchronously waiting for barrier file ${filePath}`);
    }
    Atomics.wait(view, 0, 0, 20);
  }
}

function scrubbedChildEnv(extra = {}) {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: process.env.TMPDIR ?? "",
    NODE_ENV: process.env.NODE_ENV ?? "test",
    ...extra,
  };
}

function runChild(candidateDir, childMode, args, env = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(
      process.execPath,
      [SELF_PATH, "--child", candidateDir, childMode, ...args],
      {
        env: scrubbedChildEnv(env),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("close", (code, signal) => resolvePromise({ code, signal, stdout, stderr }));
  });
}

function spawnUntilTag(candidateDir, childMode, args, tag = "READY_TO_KILL") {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      [SELF_PATH, "--child", candidateDir, childMode, ...args],
      { env: scrubbedChildEnv(), stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Child ${childMode} timed out waiting for ${tag}. stdout=${stdout} stderr=${stderr}`));
    }, 20_000);
    child.stdout.on("data", (d) => {
      stdout += d.toString();
      if (stdout.includes(tag)) {
        clearTimeout(timer);
        resolvePromise({ child, stdout, stderr: () => stderr });
      }
    });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      if (!stdout.includes(tag)) {
        reject(new Error(`Child ${childMode} exited early code=${code} signal=${signal} stderr=${stderr}`));
      }
    });
  });
}

async function loadCandidateModules(candidateDir) {
  const candidate = loadVerifiedCandidate({ candidateDir });
  const [
    clientMod,
    wsStoreMod,
    wsMod,
    routeMod,
    threadMod,
    originMod,
    inboxMod,
    resMod,
    authMod,
    conflictMod,
    eventMod,
  ] = await Promise.all([
    candidate.importModule("db/client.js"),
    candidate.importModule("workspace-store.js"),
    candidate.importModule("work-sessions.js"),
    candidate.importModule("review-handoff/route-store.js"),
    candidate.importModule("review-thread/thread-store.js"),
    candidate.importModule("mcp-origin/origin-store.js"),
    candidate.importModule("mcp-origin/return-inbox-store.js"),
    candidate.importModule("mcp-origin/admission-reservations.js"),
    candidate.importModule("mcp-origin/origin-authority.js"),
    candidate.importModule("mcp-origin/migration-conflicts.js"),
    candidate.importModule("event-log.js"),
  ]);
  return {
    candidate,
    ...clientMod,
    ...wsStoreMod,
    ...wsMod,
    ...routeMod,
    ...threadMod,
    ...originMod,
    ...inboxMod,
    ...resMod,
    ...authMod,
    ...conflictMod,
    ...eventMod,
  };
}

function seedActivatedInChild(m, db, wsId, opts = {}) {
  const workSessions = m.createWorkSessionManager(db);
  const reviewRoutes = m.createReviewRouteStore(db);
  const reviewThreads = m.createReviewThreadStore(db);
  const origins = m.createMcpOriginStore(db);
  const reservations = m.createAdmissionReservationStore(db);
  const nowMs = opts.nowMs ?? Date.now();
  const sess = workSessions.create({
    workspaceSessionId: wsId,
    submittedBy: opts.label ?? "mp-user",
    initialStatus: "drafting",
    completionPolicy: "reviewer_approval_required",
    workflowMode: "kontrol_enforced",
    requiredReviewTarget: "webui",
  });
  const orig = origins.createOrigin({
    workspaceSessionId: wsId,
    workSessionId: sess.id,
    authenticatedPrincipalId: "owner-mp",
    connectorInstanceId: `conn-${sess.id}`,
  });
  workSessions.updateOriginBinding?.(sess.id, {
    authorOriginId: orig.origin.id,
    activeOriginId: orig.origin.id,
    activeOriginGeneration: orig.origin.bindingGeneration,
  });
  let route;
  let thread;
  if (opts.stopAtStage !== "reserved") {
    route = reviewRoutes.configure({
      workSessionId: sess.id,
      ownerPrincipalId: "owner-mp",
      ownerContextId: "owner-ctx-mp",
      purpose: "review_loop",
      mode: "persistent_session_thread",
      enabled: true,
      deliveryTransport: "native_cdp",
      webuiProvider: "chatgpt",
      browserProfileId: "bp-mp",
      maxReviewRounds: 3,
    });
    thread = reviewThreads.ensureAutomatedTransportBinding({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      reviewerPrincipalId: "webui-reviewer",
      browserProfileId: "bp-mp",
    });
  }
  const basePlan = m.normalizePlannedAdmissionRouteContract({
    reviewTarget: "webui",
    deliveryTransport: "native_cdp",
    webuiProvider: "chatgpt",
    browserProfileId: "bp-mp",
    conversationMode: route?.mode ?? "persistent_session_thread",
    settlementMode: route?.settlementMode ?? "reviewer_only",
    maxReviewRounds: route?.maxReviewRounds ?? 3,
    reservationOwnerPrincipalId: "owner-mp",
    ownerPrincipalId: "owner-mp",
    ownerContextId: "owner-ctx-mp",
  });
  const boundPlan = route && thread
    ? m.bindMaterializationToAuthorizedPlan(basePlan, {
        routeId: route.id,
        routeEpoch: route.routeEpoch,
        reviewThreadId: thread.id,
      })
    : basePlan;

  let cur = reservations.createReservation({
    ownerPrincipalId: "owner-mp",
    ownerContextId: "owner-ctx-mp",
    requestDigest: m.computeAdmissionRequestDigest({ label: opts.label ?? "mp", sessId: sess.id }),
    workspaceSessionId: wsId,
    workSessionId: sess.id,
    originId: orig.origin.id,
    plannedRoute: basePlan,
    leaseMs: opts.leaseMs ?? 30_000,
    ttlMs: opts.ttlMs ?? 120_000,
    nowMs,
  });
  if (opts.stopAtStage !== "reserved") {
    const rc = reservations.transitionReservation({
      id: cur.id,
      expectedStage: "reserved",
      expectedRevision: cur.revision,
      expectedLeaseToken: cur.leaseToken,
      nextStage: "route_created",
      updates: { routeId: route.id, reviewThreadId: thread.id, plannedRoute: boundPlan },
      nowMs,
    });
    assert.equal(rc.ok, true);
    cur = rc.reservation;
  }
  if (!opts.stopAtStage || opts.stopAtStage === "activated") {
    const act = reservations.transitionReservation({
      id: cur.id,
      expectedStage: "route_created",
      expectedRevision: cur.revision,
      expectedLeaseToken: cur.leaseToken,
      nextStage: "activated",
      updates: { routeId: route.id, reviewThreadId: thread.id, plannedRoute: boundPlan },
      nowMs,
    });
    assert.equal(act.ok, true);
    cur = act.reservation;
  }
  return { sess, orig: orig.origin, route, thread, res: cur, workSessions, reviewRoutes, reviewThreads, origins, reservations };
}

async function childMain() {
  const candidateDir = process.argv[3];
  const mode = process.argv[4];
  const stateDir = process.argv[5];
  const wsId = process.argv[6];
  const m = await loadCandidateModules(candidateDir);
  const db = m.openDatabase(stateDir);
  const workSessions = m.createWorkSessionManager(db);
  const reviewRoutes = m.createReviewRouteStore(db);
  const reviewThreads = m.createReviewThreadStore(db);
  const origins = m.createMcpOriginStore(db);
  const inbox = m.createOriginReturnInboxStore(db);
  const reservations = m.createAdmissionReservationStore(db);
  const eventStore = m.createEventStore(db);

  try {
    if (mode === "seed-workspace") {
      m.createWorkspaceStore(db).createSession({ id: wsId, root: stateDir, mode: "checkout" });
      console.log("WORKSPACE_SEEDED");
      return;
    }

    // NC-21: SIGKILL at reserved / route_created / activated
    if (mode === "crash-reserved" || mode === "crash-route-created" || mode === "crash-activated") {
      const stopAtStage = mode === "crash-reserved" ? "reserved" : mode === "crash-route-created" ? "route_created" : "activated";
      const d = seedActivatedInChild(m, db, wsId, { stopAtStage, label: mode, leaseMs: 30_000 });
      console.log(JSON.stringify({
        tag: "READY_TO_KILL",
        sessionId: d.sess.id,
        originId: d.orig.id,
        reservationId: d.res.id,
        routeId: d.route?.id,
        threadId: d.thread?.id,
        staleLeaseToken: d.res.leaseToken,
        staleRevision: d.res.revision,
      }));
      await new Promise(() => {}); // Hold until SIGKILL
    }

    if (mode === "verify-crash-recovery") {
      const meta = JSON.parse(process.argv[7]);
      // K166-02: Recovery BEFORE lease expiry MUST preserve the reservation!
      const earlyRec = m.recoverAbandonedAdmissionReservations({ db, reviewRoutes, reviewThreads, eventStore, nowMs: Date.now() });
      assert.equal(earlyRec.resumed + earlyRec.compensated, 0, "Fresh crash-process lease not yet expired -> recovery must preserve it");
      // Once lease expires, recovery claims & settles!
      const rec = m.recoverAbandonedAdmissionReservations({ db, reviewRoutes, reviewThreads, eventStore, nowMs: Date.now() + 35_000 });
      const resAfter = reservations.get(meta.reservationId);
      const sessAfter = workSessions.get(meta.sessionId);
      const routeAfter = reviewRoutes.getRouteBySession(meta.sessionId);
      const origAfter = origins.getOrigin(meta.originId);
      // Late stale original owner MUST be refused!
      const lateFin = m.finalizeAdmission({
        db, reservationId: meta.reservationId, expectedRevision: meta.staleRevision, expectedLeaseToken: meta.staleLeaseToken,
        source: "live", reviewRoutes, reviewThreads, eventStore,
      });
      assert.notEqual(lateFin.kind, "finalized");
      // Repeated recovery is idempotent!
      const rec2 = m.recoverAbandonedAdmissionReservations({ db, reviewRoutes, reviewThreads, eventStore, nowMs: Date.now() + 40_000 });
      assert.equal(rec2.resumed + rec2.compensated, 0);
      console.log(JSON.stringify({
        resumed: rec.resumed,
        compensated: rec.compensated,
        stage: resAfter?.stage,
        sessionStatus: sessAfter?.status,
        routeStatus: routeAfter?.status,
        originStatus: origAfter?.status,
      }));
      return;
    }

    // NC-59 (expanded NC-21): SIGKILL INSIDE active compensation SQLite transaction!
    if (mode === "crash-during-compensation") {
      const d = seedActivatedInChild(m, db, wsId, { label: "nc59", leaseMs: 10_000 });
      m.compensateAdmissionReservation({
        db,
        reservationId: d.res.id,
        workSessionId: d.sess.id,
        originId: d.orig.id,
        expectedRevision: d.res.revision,
        expectedLeaseToken: d.res.leaseToken,
        reason: "mid-tx kill",
        eventStore,
        beforeAuthorityClose: () => {
          // We are INSIDE the immediate SQLite write transaction! Signal parent to SIGKILL!
          console.log(JSON.stringify({
            tag: "READY_TO_KILL",
            sessionId: d.sess.id,
            reservationId: d.res.id,
            originId: d.orig.id,
          }));
          // Block synchronously inside SQLite tx until OS kills us with SIGKILL!
          const sab = new SharedArrayBuffer(4);
          Atomics.wait(new Int32Array(sab), 0, 0, 30_000);
        },
      });
      return;
    }

    if (mode === "verify-nc59") {
      const meta = JSON.parse(process.argv[7]);
      // SQLite WAL rolled back the uncommitted compensation atomically!
      assert.equal(reservations.get(meta.reservationId)?.stage, "activated", "NC-59: uncommitted compensation rolled back cleanly");
      assert.equal(workSessions.get(meta.sessionId)?.status, "drafting");
      assert.equal(reviewRoutes.getRouteBySession(meta.sessionId)?.status, "active");
      // After lease expiry, fresh process recovers cleanly!
      const rec = m.recoverAbandonedAdmissionReservations({ db, reviewRoutes, reviewThreads, eventStore, nowMs: Date.now() + 20_000 });
      assert.equal(rec.resumed, 1, "NC-59: fresh process recovered cleanly after mid-compensation SIGKILL");
      assert.equal(reservations.get(meta.reservationId)?.stage, "finalized");
      assert.equal(workSessions.get(meta.sessionId)?.status, "in_progress");
      console.log("NC59_VERIFIED");
      return;
    }

    // NC-60 (expanded NC-33): SIGKILL immediately AFTER finalization commit BEFORE event publication!
    if (mode === "crash-after-commit-before-event") {
      const d = seedActivatedInChild(m, db, wsId, { label: "nc60", leaseMs: 30_000 });
      m.finalizeAdmission({
        db,
        reservationId: d.res.id,
        expectedRevision: d.res.revision,
        expectedLeaseToken: d.res.leaseToken,
        source: "live",
        reviewRoutes,
        reviewThreads,
        eventStore,
        afterCommitBeforeEvent: () => {
          console.log(JSON.stringify({
            tag: "READY_TO_KILL",
            sessionId: d.sess.id,
            reservationId: d.res.id,
          }));
          const sab = new SharedArrayBuffer(4);
          Atomics.wait(new Int32Array(sab), 0, 0, 30_000);
        },
      });
      return;
    }

    if (mode === "verify-nc60") {
      const meta = JSON.parse(process.argv[7]);
      const resBefore = reservations.get(meta.reservationId);
      assert.equal(resBefore?.stage, "finalized", "NC-60: committed finalization survived SIGKILL");
      assert.equal(resBefore?.eventDeliveryPending, true, "NC-60: pending event flag persisted atomically with commit");
      assert.equal(resBefore?.pendingEventEnvelope?.eventType, "admission.reservation.finalized");
      assert.equal(resBefore?.pendingEventEnvelope?.payload?.source, "live");
      assert.equal(eventStore.getEventsForSession(meta.sessionId).length, 0, "NC-60: event was not published before SIGKILL");

      const rep = m.replayPendingAdmissionEvents({ db, eventStore });
      assert.equal(rep.replayed, 1, "NC-60: fresh process replayed exact committed event envelope");
      assert.equal(reservations.get(meta.reservationId)?.eventDeliveryPending, false);
      const evs = eventStore.getEventsForSession(meta.sessionId);
      assert.equal(evs.length, 1);
      assert.equal(evs[0].id, resBefore.pendingEventEnvelope.eventId);
      assert.equal(evs[0].type, "admission.reservation.finalized");
      assert.equal(evs[0].payload.source, "live");
      console.log("NC60_VERIFIED");
      return;
    }

    // NC-61 (expanded NC-34): SIGKILL immediately AFTER event append BEFORE acknowledgement!
    if (mode === "crash-after-event-before-ack") {
      const d = seedActivatedInChild(m, db, wsId, { label: "nc61", leaseMs: 30_000 });
      m.finalizeAdmission({
        db,
        reservationId: d.res.id,
        expectedRevision: d.res.revision,
        expectedLeaseToken: d.res.leaseToken,
        source: "live",
        reviewRoutes,
        reviewThreads,
        eventStore,
        afterEventAppendBeforeAck: () => {
          console.log(JSON.stringify({
            tag: "READY_TO_KILL",
            sessionId: d.sess.id,
            reservationId: d.res.id,
          }));
          const sab = new SharedArrayBuffer(4);
          Atomics.wait(new Int32Array(sab), 0, 0, 30_000);
        },
      });
      return;
    }

    if (mode === "verify-nc61") {
      const meta = JSON.parse(process.argv[7]);
      assert.equal(reservations.get(meta.reservationId)?.eventDeliveryPending, true, "NC-61: ack did not commit before SIGKILL");
      assert.equal(eventStore.getEventsForSession(meta.sessionId).length, 1, "NC-61: event was already appended before SIGKILL");
      const rep = m.replayPendingAdmissionEvents({ db, eventStore });
      assert.equal(rep.replayed, 1, "NC-61: fresh process acknowledged identical replay cleanly");
      assert.equal(reservations.get(meta.reservationId)?.eventDeliveryPending, false);
      assert.equal(eventStore.getEventsForSession(meta.sessionId).length, 1, "NC-61: ZERO logical event duplication across SIGKILL");
      console.log("NC61_VERIFIED");
      return;
    }

    // NC-58 (multiprocess): Deterministic barrier between rollback and cleanup_pending persistence
    if (mode === "nc58-worker-a") {
      const barrierDir = process.argv[7];
      const d = seedActivatedInChild(m, db, wsId, { label: "nc58", leaseMs: 1_000, nowMs: Date.now() });
      const resA = m.compensateAdmissionReservation({
        db,
        reservationId: d.res.id,
        workSessionId: d.sess.id,
        expectedRevision: d.res.revision,
        expectedLeaseToken: d.res.leaseToken,
        reason: "MP Worker A failure",
        beforeAuthorityClose: () => { throw new Error("MP Worker A injected rollback"); },
        beforeFailurePersistence: () => {
          writeFileSync(join(barrierDir, "a_rolled_back.json"), JSON.stringify({ reservationId: d.res.id, sessionId: d.sess.id }), "utf8");
          waitForFileSync(join(barrierDir, "b_claimed.flag"), 15_000);
        },
      });
      console.log(JSON.stringify({ worker: "A", kind: resA.kind, code: resA.code }));
      return;
    }

    if (mode === "nc58-worker-b") {
      const barrierDir = process.argv[7];
      const resId = process.argv[8];
      // Wait for A's 1s lease to expire, then claim recovery ownership!
      db.sqlite.prepare("update work_session_admission_reservations set lease_expires_at = ? where id = ?")
        .run(new Date(Date.now() - 5_000).toISOString(), resId);
      const claimB = reservations.claimForRecovery({ id: resId, recoveryInstanceId: "mp-worker-b", leaseMs: 60_000 });
      assert.equal(claimB.ok, true);
      writeFileSync(join(barrierDir, "b_claimed.flag"), "1", "utf8");
      // Wait briefly so Worker A attempts its stale failure write while Worker B holds the lease!
      await new Promise((r) => setTimeout(r, 350));
      const checkBeforeFin = reservations.get(resId);
      assert.equal(checkBeforeFin.leaseToken, claimB.reservation.leaseToken, "NC-58 MP: Worker A did not clear Worker B lease");
      const finB = m.finalizeAdmission({
        db, reservationId: resId, expectedRevision: claimB.reservation.revision, expectedLeaseToken: claimB.reservation.leaseToken,
        source: "recovery", reviewRoutes, reviewThreads, eventStore,
      });
      assert.equal(finB.kind, "finalized");
      console.log(JSON.stringify({ worker: "B", kind: finB.kind }));
      return;
    }

    // NC-64 (multiprocess): SQLite write-lock contention spanning lease expiry!
    if (mode === "nc64-seed") {
      const d = seedActivatedInChild(m, db, wsId, { label: "nc64", leaseMs: 1_200, nowMs: Date.now() });
      console.log(JSON.stringify({ reservationId: d.res.id, sessionId: d.sess.id, revision: d.res.revision, leaseToken: d.res.leaseToken }));
      return;
    }

    if (mode === "nc64-lock-holder") {
      const barrierDir = process.argv[7];
      db.sqlite.exec("BEGIN IMMEDIATE");
      writeFileSync(join(barrierDir, "lock_acquired.flag"), "1", "utf8");
      // Hold exclusive SQLite write lock for 1.6s — spanning across the 1.2s lease expiry!
      const sab = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab), 0, 0, 1_600);
      db.sqlite.exec("COMMIT");
      console.log("LOCK_RELEASED");
      return;
    }

    if (mode === "nc64-finalizer") {
      const meta = JSON.parse(process.argv[7]);
      // Invoke finalizeAdmission BEFORE lease expiry while lock-holder holds BEGIN IMMEDIATE!
      // When this process finally acquires the write lock (>1.6s later), the 1.2s lease has expired!
      const fin = m.finalizeAdmission({
        db,
        reservationId: meta.reservationId,
        expectedRevision: meta.revision,
        expectedLeaseToken: meta.leaseToken,
        source: "live",
        reviewRoutes,
        reviewThreads,
        eventStore,
      });
      console.log(JSON.stringify({ kind: fin.kind, code: fin.code ?? null, sessionStatus: workSessions.get(meta.sessionId)?.status }));
      return;
    }

    // NC-63 (multiprocess): Two independent OS processes competing to recover same abandoned admission
    if (mode === "nc63-seed") {
      const d = seedActivatedInChild(m, db, wsId, { label: "nc63", leaseMs: 1_000, nowMs: Date.now() - 10_000 });
      console.log(JSON.stringify({ reservationId: d.res.id, sessionId: d.sess.id }));
      return;
    }
    if (mode === "nc63-recover") {
      const instanceId = process.argv[7];
      const rec = m.recoverAbandonedAdmissionReservations({ db, reviewRoutes, reviewThreads, eventStore, recoveryInstanceId: instanceId });
      console.log(JSON.stringify({ instanceId, resumed: rec.resumed, skippedLive: rec.skippedLive }));
      return;
    }

    // Cross-process claim race, reconcile race, and quiescing_source transfer persistence
    if (mode === "seed-claim-race") {
      const sess = workSessions.create({ workspaceSessionId: wsId, submittedBy: "mp-claim", completionPolicy: "reviewer_approval_required", workflowMode: "kontrol_enforced" });
      const orig = origins.createOrigin({ workspaceSessionId: wsId, workSessionId: sess.id, authenticatedPrincipalId: "agent-mp" });
      workSessions.updateOriginBinding?.(sess.id, { authorOriginId: orig.origin.id, activeOriginId: orig.origin.id, activeOriginGeneration: 1 });
      const nowIso = new Date().toISOString();
      db.sqlite.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, target_kind, target_origin_id, target_origin_generation, created_at) values ('cont_mp', ?, 'fb_mp', 'ev_mp', 1, 'changes_requested', 'fix', 'pending', 'mcp_origin', ?, 1, ?)").run(sess.id, orig.origin.id, nowIso);
      const dlv = inbox.enqueueContinuationDelivery({ workSessionId: sess.id, workspaceSessionId: wsId, continuationId: "cont_mp", feedbackId: "fb_mp", reviewEpoch: 1, verdict: "changes_requested", destinationOriginId: orig.origin.id, destinationGeneration: 1 });
      console.log(JSON.stringify({ dlvId: dlv.id, originId: orig.origin.id }));
      return;
    }
    if (mode === "race-claim") {
      const claim = inbox.claimDelivery({ deliveryId: process.argv[7], originId: process.argv[8], originGeneration: 1, leaseMs: 30_000 });
      console.log(JSON.stringify({ ok: claim.ok, code: claim.ok ? "claimed" : claim.code, replayed: claim.ok ? claim.replayed : undefined, claimGeneration: claim.ok ? claim.delivery.claimGeneration : undefined }));
      return;
    }
    if (mode === "seed-reconcile-race") {
      const sess = workSessions.create({ workspaceSessionId: wsId, submittedBy: "mp-rec", completionPolicy: "reviewer_approval_required", workflowMode: "kontrol_enforced" });
      const nowIso = new Date().toISOString();
      db.sqlite.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, target_kind, migration_conflict_group, created_at) values ('c_mp_1', ?, 'fb_mpr', 'ev_1', 1, 'changes_requested', 'p1', 'pending', 'legacy_unknown', 'dup:fb_mpr', ?)").run(sess.id, nowIso);
      db.sqlite.prepare("insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, target_kind, migration_conflict_group, created_at) values ('c_mp_2', ?, 'fb_mpr', 'ev_2', 1, 'changes_requested', 'p2', 'pending', 'legacy_unknown', 'dup:fb_mpr', ?)").run(sess.id, nowIso);
      for (const cid of ["c_mp_1", "c_mp_2"]) {
        db.sqlite.prepare("insert into continuation_migration_conflicts (id, review_id, continuation_id, session_id, original_status, has_outbox_ref, has_dispatch_attempt_ref, conflict_reason, disposition, preserved_row_json, created_at) values (?, 'fb_mpr', ?, ?, 'pending', 0, 0, 'dup', 'pending_owner_reconciliation', '{}', ?)").run(`cmc_${cid}`, cid, sess.id, nowIso);
      }
      const grp = m.listMigrationConflictGroups(db, { workSessionId: sess.id })[0];
      console.log(JSON.stringify({ sessId: sess.id, reviewId: "fb_mpr", fp: grp.groupFingerprint, winnerId: "c_mp_1" }));
      return;
    }
    if (mode === "race-reconcile") {
      const res = m.reconcileMigrationConflictGroup(db, {
        workSessionId: process.argv[7], reviewId: process.argv[8], expectedGroupFingerprint: process.argv[9],
        disposition: "keep_one", winnerContinuationId: process.argv[10], evidenceRefs: ["mp:race"],
        reason: "Concurrent cross-process reconcile race", actorPrincipalId: "owner-mp",
      });
      console.log(JSON.stringify({ ok: res.ok, code: res.ok ? "reconciled" : res.code }));
      return;
    }
    if (mode === "seed-quiescing") {
      const sess = workSessions.create({ workspaceSessionId: wsId, submittedBy: "mp-trf", completionPolicy: "reviewer_approval_required", workflowMode: "kontrol_enforced" });
      const origA = origins.createOrigin({ workspaceSessionId: wsId, workSessionId: sess.id, authenticatedPrincipalId: "agent-a", connectorInstanceId: "conn-a" });
      const origB = origins.createOrigin({ workspaceSessionId: wsId, workSessionId: sess.id, authenticatedPrincipalId: "agent-b", connectorInstanceId: "conn-b" });
      workSessions.updateOriginBinding?.(sess.id, { authorOriginId: origA.origin.id, activeOriginId: origA.origin.id, activeOriginGeneration: 1 });
      const nowIso = new Date().toISOString();
      const transferId = `tr_mp_${sess.id}`;
      db.sqlite.prepare(`
        insert into origin_transfer_intents (
          id, work_session_id, source_submission_id, invitation_id, from_origin_id, from_origin_generation,
          to_origin_id, to_origin_generation, state, client_mutation_id, reason, outstanding_processes_json,
          context_transfer_packet_json, context_transfer_sha256, created_by_principal_id, created_at, updated_at
        ) values (?, ?, 'sub_mp', 'inv_mp', ?, 1, ?, 1, 'quiescing_source', 'mut_tr_mp', 'mp test', '[]', '{}', ?, 'owner-mp', ?, ?)
      `).run(transferId, sess.id, origA.origin.id, origB.origin.id, "0".repeat(64), nowIso, nowIso);
      console.log(JSON.stringify({ sessId: sess.id, origAId: origA.origin.id, resumeTokenA: origA.resumeToken, transferId }));
      return;
    }
    if (mode === "verify-quiescing") {
      const meta = JSON.parse(process.argv[7]);
      const row = db.sqlite.prepare("select id, state from origin_transfer_intents where work_session_id = ?").get(meta.sessId);
      assert.equal(row?.id, meta.transferId);
      assert.equal(row?.state, "quiescing_source");
      const guard = m.enforceActiveOriginMutationAuthority({
        db,
        workSessions,
        workspaceId: wsId,
        connectionContext: {
          authenticatedRole: "client",
          authenticatedPrincipalId: "agent-a",
          presentedOriginId: meta.origAId,
          connectorInstanceId: "conn-a",
        },
        activeWorkSessionId: meta.sessId,
      });
      assert.equal(guard.ok, false);
      assert.equal(guard.code, "origin_transfer_quiescing");
      console.log("QUIESCING_VERIFIED");
      return;
    }
  } finally {
    db.close();
  }
}

async function parentMain() {
  const cli = parseCandidateCliArgs();
  const candidate = loadVerifiedCandidate({
    candidateDir: cli.candidateDir,
    expectedBuildId: cli.expectedBuildId,
  });
  const candidateDir = candidate.candidateDir;
  const root = mkdtempSync(join(tmpdir(), "kontrol-mp-cand-"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const wsId = "ws_mp_cand";

  try {
    const seeded = await runChild(candidateDir, "seed-workspace", [stateDir, wsId]);
    assert.equal(seeded.code, 0, seeded.stderr);

    // 1. NC-21: SIGKILL at reserved, route_created, activated
    for (const stageMode of ["crash-reserved", "crash-route-created", "crash-activated"]) {
      const spawned = await spawnUntilTag(candidateDir, stageMode, [stateDir, wsId]);
      const line = spawned.stdout.trim().split("\n").find((l) => l.includes("READY_TO_KILL"));
      const meta = JSON.parse(line);
      spawned.child.kill("SIGKILL");
      await new Promise((r) => spawned.child.once("exit", r));
      const verified = await runChild(candidateDir, "verify-crash-recovery", [stateDir, wsId, JSON.stringify(meta)]);
      assert.equal(verified.code, 0, `${stageMode} verify failed: ${verified.stderr}`);
      const out = JSON.parse(verified.stdout.trim().split("\n").at(-1));
      if (stageMode === "crash-activated") {
        assert.equal(out.resumed, 1);
        assert.equal(out.stage, "finalized");
        assert.equal(out.sessionStatus, "in_progress");
      } else {
        assert.equal(out.compensated, 1);
        assert.equal(out.stage, "compensated");
        assert.equal(out.sessionStatus, "failed");
      }
      console.log(`MP PASS [NC-21]: ${stageMode} SIGKILL -> ${out.stage}/${out.sessionStatus}`);
    }

    // 2. NC-59 (expanded NC-21): SIGKILL during active compensation SQLite transaction!
    {
      const spawned = await spawnUntilTag(candidateDir, "crash-during-compensation", [stateDir, wsId]);
      const meta = JSON.parse(spawned.stdout.trim().split("\n").find((l) => l.includes("READY_TO_KILL")));
      spawned.child.kill("SIGKILL");
      await new Promise((r) => spawned.child.once("exit", r));
      const v59 = await runChild(candidateDir, "verify-nc59", [stateDir, wsId, JSON.stringify(meta)]);
      assert.equal(v59.code, 0, `NC-59 verify failed: ${v59.stderr}`);
      assert.ok(v59.stdout.includes("NC59_VERIFIED"));
      console.log("MP PASS [NC-59]: SIGKILL mid-compensation rolled back atomically and recovered cleanly");
    }

    // 3. NC-60 (expanded NC-33): SIGKILL immediately after finalization commit before event publication!
    {
      const spawned = await spawnUntilTag(candidateDir, "crash-after-commit-before-event", [stateDir, wsId]);
      const meta = JSON.parse(spawned.stdout.trim().split("\n").find((l) => l.includes("READY_TO_KILL")));
      spawned.child.kill("SIGKILL");
      await new Promise((r) => spawned.child.once("exit", r));
      const v60 = await runChild(candidateDir, "verify-nc60", [stateDir, wsId, JSON.stringify(meta)]);
      assert.equal(v60.code, 0, `NC-60 verify failed: ${v60.stderr}`);
      assert.ok(v60.stdout.includes("NC60_VERIFIED"));
      console.log("MP PASS [NC-60 / NC-33]: SIGKILL post-commit pre-event recovered exact canonical envelope");
    }

    // 4. NC-61 (expanded NC-34): SIGKILL immediately after event append before acknowledgement!
    {
      const spawned = await spawnUntilTag(candidateDir, "crash-after-event-before-ack", [stateDir, wsId]);
      const meta = JSON.parse(spawned.stdout.trim().split("\n").find((l) => l.includes("READY_TO_KILL")));
      spawned.child.kill("SIGKILL");
      await new Promise((r) => spawned.child.once("exit", r));
      const v61 = await runChild(candidateDir, "verify-nc61", [stateDir, wsId, JSON.stringify(meta)]);
      assert.equal(v61.code, 0, `NC-61 verify failed: ${v61.stderr}`);
      assert.ok(v61.stdout.includes("NC61_VERIFIED"));
      console.log("MP PASS [NC-61 / NC-34]: SIGKILL post-event pre-ack acknowledged with zero logical duplication");
    }

    // 5. NC-58 (multiprocess): Deterministic two-process barrier between compensation rollback and failure persistence
    {
      const barrierDir = join(root, "b58");
      mkdirSync(barrierDir, { recursive: true });
      const procAPromise = runChild(candidateDir, "nc58-worker-a", [stateDir, wsId, barrierDir]);
      await waitForFile(join(barrierDir, "a_rolled_back.json"), 15_000);
      const { readFileSync } = await import("node:fs");
      const metaA = JSON.parse(readFileSync(join(barrierDir, "a_rolled_back.json"), "utf8"));
      const procB = await runChild(candidateDir, "nc58-worker-b", [stateDir, wsId, barrierDir, metaA.reservationId]);
      const procA = await procAPromise;
      assert.equal(procA.code, 0, procA.stderr);
      assert.equal(procB.code, 0, procB.stderr);
      const resA = JSON.parse(procA.stdout.trim().split("\n").at(-1));
      const resB = JSON.parse(procB.stdout.trim().split("\n").at(-1));
      assert.equal(resA.kind, "stale_reservation");
      assert.equal(resA.code, "ownership_lost_during_failure");
      assert.equal(resB.kind, "finalized");
      console.log("MP PASS [NC-58]: two-process barrier proved stale failure persistence preserves replacement Worker B");
    }

    // 6. NC-64 (multiprocess): SQLite write-lock contention spanning lease expiry -> expired owner refused!
    {
      const barrierDir = join(root, "b64");
      mkdirSync(barrierDir, { recursive: true });
      const s64 = await runChild(candidateDir, "nc64-seed", [stateDir, wsId]);
      assert.equal(s64.code, 0, s64.stderr);
      const meta64 = JSON.parse(s64.stdout.trim().split("\n").at(-1));
      const holderPromise = runChild(candidateDir, "nc64-lock-holder", [stateDir, wsId, barrierDir]);
      await waitForFile(join(barrierDir, "lock_acquired.flag"), 10_000);
      // Launch finalizer while lease is STILL valid, while holder keeps BEGIN IMMEDIATE across lease expiry!
      const finPromise = runChild(candidateDir, "nc64-finalizer", [stateDir, wsId, JSON.stringify(meta64)]);
      const [holder, fin] = await Promise.all([holderPromise, finPromise]);
      assert.equal(holder.code, 0, holder.stderr);
      assert.equal(fin.code, 0, fin.stderr);
      const out64 = JSON.parse(fin.stdout.trim().split("\n").at(-1));
      assert.equal(out64.kind, "rejected", `NC-64: expected rejected after lock contention past lease expiry, got ${JSON.stringify(out64)}`);
      assert.equal(out64.code, "lease_expired");
      assert.equal(out64.sessionStatus, "drafting");
      console.log("MP PASS [NC-64]: SQLite write-lock contention spanning lease expiry refused stale owner (lease_expired)");
    }

    // 7. NC-63 (multiprocess): Two competing OS processes recovering same abandoned admission -> exactly 1 winner!
    {
      const nc63State = join(root, "state_nc63");
      mkdirSync(nc63State, { recursive: true });
      const seedWs63 = await runChild(candidateDir, "seed-workspace", [nc63State, wsId]);
      assert.equal(seedWs63.code, 0, seedWs63.stderr);
      const s63 = await runChild(candidateDir, "nc63-seed", [nc63State, wsId]);
      assert.equal(s63.code, 0, s63.stderr);
      const [r1, r2] = await Promise.all([
        runChild(candidateDir, "nc63-recover", [nc63State, wsId, "mp-rec-1"]),
        runChild(candidateDir, "nc63-recover", [nc63State, wsId, "mp-rec-2"]),
      ]);
      assert.equal(r1.code, 0, r1.stderr);
      assert.equal(r2.code, 0, r2.stderr);
      const o1 = JSON.parse(r1.stdout.trim().split("\n").at(-1));
      const o2 = JSON.parse(r2.stdout.trim().split("\n").at(-1));
      assert.equal(o1.resumed + o2.resumed, 1, `NC-63: expected exactly 1 winning process, got ${JSON.stringify([o1, o2])}`);
      console.log(`MP PASS [NC-63]: competing recovery OS processes yielded exclusive winner (${JSON.stringify([o1, o2])})`);
    }

    // 8. Cross-process claim race, reconcile race, and quiescing_source restart persistence
    {
      const sClaim = await runChild(candidateDir, "seed-claim-race", [stateDir, wsId]);
      assert.equal(sClaim.code, 0, sClaim.stderr);
      const { dlvId, originId } = JSON.parse(sClaim.stdout.trim().split("\n").at(-1));
      const [c1, c2] = await Promise.all([
        runChild(candidateDir, "race-claim", [stateDir, wsId, dlvId, originId]),
        runChild(candidateDir, "race-claim", [stateDir, wsId, dlvId, originId]),
      ]);
      assert.equal(c1.code, 0, c1.stderr);
      assert.equal(c2.code, 0, c2.stderr);
      const p1 = JSON.parse(c1.stdout.trim().split("\n").at(-1));
      const p2 = JSON.parse(c2.stdout.trim().split("\n").at(-1));
      assert.equal([p1, p2].filter((x) => x.ok && x.replayed === false).length, 1);
      assert.equal([p1, p2].filter((x) => x.ok && x.claimGeneration === 1).length, 2);
      console.log("MP PASS: cross-process claim race -> 1 fresh + 1 idempotent replay at gen=1");
    }
    {
      const sRec = await runChild(candidateDir, "seed-reconcile-race", [stateDir, wsId]);
      assert.equal(sRec.code, 0, sRec.stderr);
      const { sessId, reviewId, fp, winnerId } = JSON.parse(sRec.stdout.trim().split("\n").at(-1));
      const [r1, r2] = await Promise.all([
        runChild(candidateDir, "race-reconcile", [stateDir, wsId, sessId, reviewId, fp, winnerId]),
        runChild(candidateDir, "race-reconcile", [stateDir, wsId, sessId, reviewId, fp, winnerId]),
      ]);
      assert.equal(r1.code, 0, r1.stderr);
      assert.equal(r2.code, 0, r2.stderr);
      const o1 = JSON.parse(r1.stdout.trim().split("\n").at(-1));
      const o2 = JSON.parse(r2.stdout.trim().split("\n").at(-1));
      assert.equal([o1.ok, o2.ok].filter(Boolean).length, 1);
      console.log("MP PASS: cross-process reconcile race -> 1 winner, 1 loser");
    }
    {
      const sQ = await runChild(candidateDir, "seed-quiescing", [stateDir, wsId]);
      assert.equal(sQ.code, 0, sQ.stderr);
      const metaQ = JSON.parse(sQ.stdout.trim().split("\n").at(-1));
      const vQ = await runChild(candidateDir, "verify-quiescing", [stateDir, wsId, JSON.stringify(metaQ)]);
      assert.equal(vQ.code, 0, vQ.stderr);
      assert.ok(vQ.stdout.includes("QUIESCING_VERIFIED"));
      console.log("MP PASS: quiescing_source transferId persisted & froze source writes in fresh process");
    }

    console.log(`COMPILED-CANDIDATE MULTI-PROCESS BARRIER SUITE: ALL PASSED (buildId=${candidate.metadata.buildId}, sha256=${candidate.recomputedContentSha256})`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (isChild) {
  await childMain();
} else {
  await parentMain();
}
