/**
 * Durable Protocol Qualification Lifecycle Test Suite (Q-001, Q-002, Q-003, Q-004).
 *
 * Verifies:
 * - Q-001: Idempotent admission via `clientMutationId` (returns same
 *   `qualificationId` / `workSessionId` without creating duplicate fixtures).
 * - Q-002: Explicit `qualification_runs` fixture registration — `inspect`,
 *   `await`, `cancel`, and `finalize` reject ordinary non-fixture production
 *   work sessions.
 * - Q-003: Immutable admission identity (`buildId`, `toolSurfaceVersion`,
 *   `subjectFingerprint`, `provider`, `conversationMode`, `settlementMode`) —
 *   finalization rejects mixed-build / mixed-provider drift.
 * - Q-004: Separate `executionStatus` vs `fixtureLifecycle` — finalized passing
 *   run stays `passed` with `fixtureLifecycle === "cleaned"` after cleanup and
 *   on repeated idempotent `finalize` / `cancel` calls.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createAgentRegistryManager } from "../../acp-registry.js";
import type { BridgeConfig } from "../../bridge/context.js";
import { createContinuationManager } from "../../continuation.js";
import { openDatabase } from "../../db/client.js";
import { reviewBrowserProfiles, reviewThreadMessages } from "../../db/schema.js";
import { createDispatchOutbox } from "../../dispatch-outbox.js";
import { createEventStore } from "../../event-log.js";
import { createDefaultWebUiProviderRegistry } from "../../review-browser/provider-registry.js";
import { recordDeliverySettlementCommit } from "../../review-browser/settlement-provenance.js";
import { createReviewRouteStore } from "../../review-handoff/route-store.js";
import { createReviewThreadStore } from "../../review-thread/thread-store.js";
import { createReviewWorkflowService } from "../../review-workflow.js";
import { createWorkSessionManager } from "../../work-sessions.js";
import { SqliteWorkspaceStore } from "../../workspace-store.js";
import { createProtocolQualificationLifecycle } from "./lifecycle.js";

const dir = mkdtempSync(join(tmpdir(), "kontrol-proto-qual-"));
const db = openDatabase(dir);
const buildMetaPath = join(dir, "build-meta.json");

function writeBuildMeta(buildId: string) {
  writeFileSync(
    buildMetaPath,
    JSON.stringify({ buildId, workspaceAppBuildId: `app-${buildId}` }),
    "utf8",
  );
}

try {
  writeBuildMeta("build-q003-initial");
  const workspaces = new SqliteWorkspaceStore(db);
  const workSessions = createWorkSessionManager(db);
  const eventStore = createEventStore(db);
  const continuationManager = createContinuationManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const reviewRoutes = createReviewRouteStore(db);
  const reviewThreads = createReviewThreadStore(db);
  const dispatchOutbox = createDispatchOutbox(db);
  const workflow = createReviewWorkflowService({
    workSessions,
    eventStore,
    continuationManager,
    agentRegistry,
    db,
    reviewRoutes,
    dispatchOutbox,
  });

  const ws = workspaces.createSession({ id: "ws-proto-qual", root: dir });
  const nowIso = new Date().toISOString();
  db.db.insert(reviewBrowserProfiles).values({
    id: "prof-proto-qual",
    ownerPrincipalId: "owner-proto-qual",
    browserEngine: "chromium",
    mode: "controlled",
    status: "ready",
    authState: "authenticated",
    authRevision: 1,
    accountIdentitySha256: "a".repeat(64),
    accountIdentityAssurance: "verified",
    generation: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  }).run();

  const config = {
    db,
    workspaces,
    workSessions,
    eventStore,
    continuationManager,
    agentRegistry,
    reviewRoutes,
    reviewThreads,
    dispatchOutbox,
    reviewWorkflow: workflow,
    principalId: "owner-proto-qual",
    webuiProviders: createDefaultWebUiProviderRegistry(),
    webuiProjectService: {
      resolveBrowserProfile: () => ({
        ok: true,
        profileId: "prof-proto-qual",
        provider: "chatgpt",
      }),
    },
    serverConfig: {
      webuiBrowserProfileId: "prof-proto-qual",
    },
    currentAuthContext: () => ({
      authenticated: true,
      principalId: "owner-proto-qual",
      isReviewer: true,
      mcpSessionId: "mcp-sess-proto",
      clientName: "proto-qual-test",
    }),
  } as unknown as BridgeConfig;

  const lifecycle = createProtocolQualificationLifecycle(config, buildMetaPath);

  // Q-002: Ordinary non-fixture production work session MUST be rejected by inspect/cancel/finalize
  const prodSession = workSessions.create({
    workspaceSessionId: ws.id,
    submittedBy: "owner-proto-qual",
    completionPolicy: "webui_approval_required",
  });
  assert.equal(
    lifecycle.inspectRun(prodSession.id),
    undefined,
    "Q-002: inspectRun MUST return undefined for non-fixture production work session",
  );
  const cancelProd = lifecycle.cancelRun(prodSession.id);
  assert.equal(cancelProd.ok, false, "Q-002: cancelRun MUST reject non-fixture production work session");
  assert.equal(
    workSessions.get(prodSession.id)?.status,
    "in_progress",
    "Q-002: production work session MUST remain untouched after rejected cancelRun",
  );
  const finalizeProd = lifecycle.finalizeRun(prodSession.id);
  assert.equal(finalizeProd.ok, false, "Q-002: finalizeRun MUST reject non-fixture production work session");

  // Q-001: Idempotent admission via clientMutationId
  const admitted1 = await lifecycle.admitRun({
    workspaceId: ws.id,
    protocol: "kontrol.review-browser-prompt.v1",
    profileId: "prof-proto-qual",
    provider: "chatgpt",
    conversationMode: "isolated_review",
    settlementMode: "reviewer_only",
    clientMutationId: "qual-idem-001",
  });
  if (!admitted1.ok) throw new Error(`admitRun #1 failed: ${admitted1.error}`);

  const admitted2 = await lifecycle.admitRun({
    workspaceId: ws.id,
    protocol: "kontrol.review-browser-prompt.v1",
    profileId: "prof-proto-qual",
    provider: "chatgpt",
    conversationMode: "isolated_review",
    settlementMode: "reviewer_only",
    clientMutationId: "qual-idem-001",
  });
  if (!admitted2.ok) throw new Error(`admitRun #2 replay failed: ${admitted2.error}`);
  assert.equal(
    admitted2.run.qualificationId,
    admitted1.run.qualificationId,
    "Q-001: repeated clientMutationId MUST return the exact same qualificationId without duplicating fixtures",
  );
  assert.equal(admitted2.run.admissionBuildId, "build-q003-initial");
  assert.equal(admitted2.run.executionStatus, "pending");
  assert.equal(admitted2.run.fixtureLifecycle, "active");

  // Simulate authentic settlement commit for this qualification fixture
  const qualId = admitted1.run.qualificationId;
  const route = reviewRoutes.getRouteBySession(qualId);
  assert.ok(route, "admitRun must create a review route");
  const msg = db.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.threadId, admitted1.run.reviewThreadId!)).get();
  assert.ok(msg, "admitRun must enqueue a review_thread_messages row");
  const turnId = `turn-proto-${Date.now()}`;
  db.sqlite.prepare(`
    insert into review_browser_turns (
      id, review_thread_id, review_message_id, profile_id, route_epoch, attempt_number,
      prompt_sha256, state, delivery_phase, created_at
    ) values (?, ?, ?, ?, ?, 1, ?, 'feedback_committed', 'settled', ?)
  `).run(turnId, admitted1.run.reviewThreadId!, msg.id, "prof-proto-qual", route.routeEpoch, "f".repeat(64), nowIso);
  recordDeliverySettlementCommit(db, {
    deliveryId: turnId,
    protocol: "kontrol.review-browser-prompt.v1",
    authorityKind: "authenticated_reviewer",
    principalId: "owner-proto-qual",
    connectorIdentity: "connector-proto-qual",
    provider: "chatgpt",
    settlementMode: "reviewer_only",
    normalizedRequestSha256: "f".repeat(64),
    resourceId: msg.id,
    workSessionId: qualId,
    routeId: route.id,
    routeEpoch: route.routeEpoch,
    outcomeId: "settle-proto-1",
    result: { ok: true },
    committedAt: nowIso,
  });

  // Q-003: Mixed-build drift MUST fail closed instead of certifying under a different build!
  writeBuildMeta("build-q003-drifted");
  const driftedInspect = lifecycle.inspectRun(qualId);
  assert.ok(driftedInspect);
  assert.equal(driftedInspect.state, "failed", "Q-003: buildId drift between admission and inspection MUST fail");
  assert.match(driftedInspect.detail, /admitted on build .* mixed-generation/i);
  const driftedFinalize = lifecycle.finalizeRun(qualId);
  assert.equal(driftedFinalize.ok, false, "Q-003: finalizeRun MUST refuse mixed-build finalization");

  // Restore exact admission build -> now inspect passes and finalize persists immutable passed + cleans fixture!
  writeBuildMeta("build-q003-initial");
  const passingInspect = lifecycle.inspectRun(qualId);
  assert.ok(passingInspect);
  assert.equal(passingInspect.state, "passed", `Expected passed on matching build, got ${JSON.stringify(passingInspect)}`);

  // Q-004: Finalize marks passed + cleans fixture; repeated finalize & subsequent cancel MUST preserve `passed`!
  const finalized1 = lifecycle.finalizeRun(qualId);
  if (!finalized1.ok) throw new Error(`finalizeRun #1 failed: ${finalized1.error}`);
  assert.equal(finalized1.run.state, "passed");
  assert.equal(finalized1.run.executionStatus, "passed");
  assert.equal(finalized1.run.fixtureLifecycle, "cleaned");

  // Underlying disposable work session was cleaned up, yet inspectRun STILL projects `passed` + `cleaned` (never `cancelled`!)
  const inspectedAfterCleanup = lifecycle.inspectRun(qualId);
  assert.ok(inspectedAfterCleanup);
  assert.equal(inspectedAfterCleanup.state, "passed", "Q-004: cleanup MUST NOT turn a finalized passing run into cancelled");
  assert.equal(inspectedAfterCleanup.executionStatus, "passed");
  assert.equal(inspectedAfterCleanup.fixtureLifecycle, "cleaned");

  // Repeated finalize is idempotent
  const finalized2 = lifecycle.finalizeRun(qualId);
  assert.equal(finalized2.ok, true, "Q-004: repeated finalizeRun MUST be idempotent");
  if (finalized2.ok) {
    assert.equal(finalized2.run.state, "passed");
    assert.equal(finalized2.run.executionStatus, "passed");
    assert.equal(finalized2.run.fixtureLifecycle, "cleaned");
  }

  // Subsequent cancel on an already-passed run MUST NOT flip it to cancelled
  const cancelAfterPass = lifecycle.cancelRun(qualId);
  assert.equal(cancelAfterPass.ok, true);
  if (cancelAfterPass.ok) {
    assert.equal(cancelAfterPass.run.executionStatus, "passed");
  }

  // Q-008: Reusing clientMutationId with a changed workspace/provider/mode MUST fail with idempotency_conflict!
  const conflictAdmit = await lifecycle.admitRun({
    workspaceId: ws.id,
    protocol: "kontrol.review-browser-prompt.v1",
    profileId: "prof-proto-qual",
    provider: "gemini", // Changed provider!
    conversationMode: "isolated_review",
    settlementMode: "reviewer_only",
    clientMutationId: "qual-idem-001",
  });
  assert.equal(conflictAdmit.ok, false, "Q-008: conflicting clientMutationId parameters MUST be rejected");
  if (!conflictAdmit.ok) assert.match(conflictAdmit.error, /idempotency_conflict/i);

  // Q-010: Foreign principal without globalRecoveryCapability is DENIED inspect/cancel/finalize!
  const foreignLifecycle = createProtocolQualificationLifecycle({
    ...config,
    principalId: "foreign-reviewer-2",
    connectionContext: {
      authenticatedRole: "reviewer",
      authSource: "oauth",
      authenticatedPrincipalId: "foreign-reviewer-2",
      globalRecoveryCapability: false,
    },
  } as unknown as BridgeConfig, buildMetaPath);
  assert.equal(foreignLifecycle.inspectRunAuthorized(qualId).ok, false, "Q-010: foreign principal denied inspect");
  assert.equal(foreignLifecycle.cancelRun(qualId).ok, false, "Q-010: foreign principal denied cancel");
  assert.equal(foreignLifecycle.finalizeRun(qualId).ok, false, "Q-010: foreign principal denied finalize");

  // Q-011: Partially admitted run (stopped at `fixture_created`) resumes cleanly on retry with same clientMutationId!
  const partialWs = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "webui-qualification", principalId: "owner-proto-qual" });
  const partialArgs = {
    workspaceId: ws.id,
    protocol: "kontrol.review-browser-prompt.v1" as const,
    profileId: "prof-proto-qual",
    provider: "chatgpt",
    conversationMode: "isolated_review" as const,
    settlementMode: "reviewer_only" as const,
    clientMutationId: "qual-resume-phase-001",
  };
  const { computeQualificationRequestFingerprint } = await import("./lifecycle.js");
  const { createQualificationRunStore } = await import("./run-store.js");
  createQualificationRunStore(db).create({
    qualificationId: partialWs.id,
    workSessionId: partialWs.id,
    workspaceSessionId: ws.id,
    ownerPrincipalId: "owner-proto-qual",
    kind: "webui_round_trip",
    protocol: partialArgs.protocol,
    clientMutationId: partialArgs.clientMutationId,
    requestFingerprint: computeQualificationRequestFingerprint(partialArgs),
    admissionPhase: "fixture_created",
    admissionBuildId: "build-q003-initial",
    admissionToolSurfaceVersion: "v1",
    admissionSubjectFingerprint: "b".repeat(64),
    provider: "chatgpt",
    browserProfileId: "prof-proto-qual",
    conversationMode: "isolated_review",
    settlementMode: "reviewer_only",
  });
  const resumed = await lifecycle.admitRun(partialArgs);
  assert.equal(resumed.ok, true, "Q-011: retried partial admission MUST resume and finish remaining phases");
  if (resumed.ok) {
    assert.equal(resumed.run.qualificationId, partialWs.id);
    assert.equal(resumed.run.admissionPhase, "active");
    assert.ok(resumed.run.routeId && resumed.run.reviewThreadId && resumed.run.messageId);
  }

  console.log("protocol-qualification.test.ts: all Q-001..Q-011 assertions passed");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
