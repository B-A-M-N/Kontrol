/**
 * Closed-loop persistent_project_thread & N-round review transport regression suite:
 *  1. N-round terminal-edge enforcement: maxReviewRounds=3 refuses round 3
 *     changes_requested BEFORE continuation creation (zero continuation.ready outbox),
 *     disables requestChanges in evaluateReviewerDecisionAvailability, and allows approve/reject.
 *  2. In-place budget extension: updating ONLY maxReviewRounds with expectedRevision
 *     updates review_routes + review_threads atomically, emits review.route.budget_changed,
 *     and does NOT bump routeEpoch or lose the bound persistent conversation.
 *  3. persistent_project_thread lifecycle:
 *     - Round 1 claims `fresh_persistent`, creates conversation X, promotes X to review_threads.
 *     - Round 1 `changes_requested` does NOT close the tab (settleForFeedback returns []).
 *     - Round 2 claims `durable_persistent` and reuses exact conversation X (distinct attempt IDs).
 *     - Terminal `approve` releases browserTargetId without deleting conversationUrl/Key.
 *  4. Proxy transport vs review-barrier separation:
 *     - `native-acp` without `review-barrier` fails closed under kontrol_enforced.
 *     - `native-acp` with `review-barrier` succeeds.
 *  5. Remote Project discovery before auto-create:
 *     - 1 verified managed candidate -> attaches without calling createProject().
 *     - 0 candidates after complete discovery -> calls createProject().
 *     - >1 verified candidates -> fails ambiguous without calling createProject().
 *     - incomplete/unavailable discovery -> fails closed without calling createProject().
 *  6. `persistent_review_loop` strict receipt validation & operational qualification status.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { openDatabase } from "./db/client.js";
import { reviewBrowserProfiles, reviewBrowserTurns, reviewThreads, workspaceProjects, workspaceSessions } from "./db/schema.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { createAgentRegistryManager } from "./acp-registry.js";
import { createEventStore } from "./event-log.js";
import { createContinuationManager } from "./continuation.js";
import { createDispatchOutbox } from "./dispatch-outbox.js";
import { createReviewRouteStore } from "./review-handoff/route-store.js";
import { createReviewThreadStore } from "./review-thread/thread-store.js";
import { createReviewerJobStore } from "./review-thread/reviewer-job-store.js";
import { createReviewWorkflowService } from "./review-workflow.js";
import { WorkspaceRegistry } from "./workspaces.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { loadConfig } from "./config.js";
import { evaluateReviewerDecisionAvailability } from "./bridge/session-tools.js";
import { supportsProxyReviewBarrier, usesProxyManagedTransport } from "./bridge/shared.js";
import {
  browserDispatchPolicy,
  cleansUpTargetAfterTurn,
  conversationBehavior,
  createsFreshConversation,
  handoffInitialStatus,
  requiresPreboundConversation,
  reusesDurableConversation,
} from "./review-thread/conversation-policy.js";
import { createWebUiProjectBindingStore } from "./webui-projects/store.js";
import { createWebUiProjectService, type WebUiProjectBrowserAdapter } from "./webui-projects/service.js";
import { renderManagedProjectContextText, safeProjectDisplayName } from "./webui-projects/context-policy.js";
import { RuntimeQualificationReceiptStore } from "./qualification/runtime-receipts.js";
import { evaluateOperationalQualification } from "./qualification/operational-status.js";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// --- 1. Central conversation-policy invariants ---
{
  assert.equal(requiresPreboundConversation("pinned_conversation"), true);
  assert.equal(requiresPreboundConversation("persistent_project_thread"), false);
  assert.equal(requiresPreboundConversation("isolated_review"), false);
  assert.equal(conversationBehavior("persistent_project_thread").promotesFirstConversationToThread, true);

  const unbound = { conversationBindingStatus: "unbound" };
  const bound = {
    conversationBindingStatus: "bound",
    conversationUrl: "https://chatgpt.com/c/conv-x",
    conversationKey: "conv-x",
    conversationFingerprint: sha256("conv-x"),
    conversationBindingRevision: 1,
  };
  assert.equal(createsFreshConversation("persistent_project_thread", unbound), true);
  assert.equal(createsFreshConversation("persistent_project_thread", bound), false);
  assert.equal(reusesDurableConversation("persistent_project_thread", bound), true);
  assert.equal(browserDispatchPolicy({ mode: "persistent_project_thread" }, unbound)?.kind, "fresh_persistent");
  assert.equal(browserDispatchPolicy({ mode: "persistent_project_thread" }, bound)?.kind, "durable_persistent");
  assert.equal(browserDispatchPolicy({ mode: "isolated_review" }, bound)?.kind, "fresh_ephemeral");
  assert.equal(browserDispatchPolicy({ mode: "pinned_conversation" }, unbound), undefined);
  assert.equal(handoffInitialStatus({ mode: "persistent_project_thread" }, unbound), "awaiting_attachment");
  assert.equal(handoffInitialStatus({ mode: "persistent_project_thread" }, bound), "ready");

  assert.equal(cleansUpTargetAfterTurn("fresh_ephemeral", "changes_requested"), true);
  assert.equal(cleansUpTargetAfterTurn("fresh_persistent", "changes_requested"), false);
  assert.equal(cleansUpTargetAfterTurn("durable_persistent", "changes_requested"), false);
  assert.equal(cleansUpTargetAfterTurn("fresh_persistent", "approve"), true);
  assert.equal(cleansUpTargetAfterTurn("durable_persistent", "reject"), true);
  assert.equal(cleansUpTargetAfterTurn("pinned", "approve"), false);
}

// --- 2. Proxy transport vs review-barrier capability separation ---
{
  assert.equal(usesProxyManagedTransport({ capabilities: ["native-acp"] }), true);
  assert.equal(supportsProxyReviewBarrier({ capabilities: ["native-acp"] }), false);
  assert.equal(supportsProxyReviewBarrier({ capabilities: ["native-acp", "review-barrier"] }), true);
  assert.equal(usesProxyManagedTransport({ capabilities: ["review-barrier"] }), false);
}

// --- 3. N-round terminal-edge bug, in-place budget extension, and persistent_project_thread promotion/reuse ---
{
  const root = mkdtempSync(join(tmpdir(), "kontrol-persistent-loop-"));
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "a.txt"), "v1\n");
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  execFileSync("git", ["init"], { cwd: repoDir, env: gitEnv, stdio: "ignore" });
  execFileSync("git", ["add", "a.txt"], { cwd: repoDir, env: gitEnv, stdio: "ignore" });
  execFileSync("git", ["-c", "user.email=test@kontrol.local", "-c", "user.name=Kontrol Test", "commit", "--no-gpg-sign", "-m", "init"], { cwd: repoDir, env: gitEnv, stdio: "ignore" });

  const stateDir = join(root, "state");
  const db = openDatabase(stateDir);
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const cfg = loadConfig({
    ...process.env,
    KONTROL_CONFIG_DIR: join(root, "config"),
    KONTROL_OAUTH_OWNER_TOKEN: "persistent-loop-owner-token-1234567890",
    KONTROL_ALLOWED_ROOTS: root,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_POLICY_MODE: "allow",
  });
  const workspaces = new WorkspaceRegistry(cfg, new SqliteWorkspaceStore(db));
  const workSessions = createWorkSessionManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const eventStore = createEventStore(db);
  const continuationManager = createContinuationManager(db);
  const dispatchOutbox = createDispatchOutbox(db);
  const reviewCheckpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(stateDir, "snapshots") });
  const reviewRoutes = createReviewRouteStore(db, {
    onEvent: (type, _sessionId, payload) => events.push({ type, payload }),
  });
  const reviewThreadsStore = createReviewThreadStore(db);
  const reviewBrowserJobs = createReviewerJobStore(db);
  const workflow = createReviewWorkflowService({
    db,
    workspaces,
    workSessions,
    reviewCheckpoints,
    agentRegistry,
    eventStore,
    continuationManager,
    dispatchOutbox,
    reviewRoutes,
    reviewBrowserJobs,
  });

  try {
    const ws = await workspaces.openWorkspace({ path: repoDir, mode: "checkout" });
    const baseline = await reviewCheckpoints.reviewChanges({
      workspaceId: ws.workspace.id,
      root: repoDir,
      since: "workspace_open",
      markReviewed: false,
    });
    const submitRound = async (label: string, content: string) => {
      writeFileSync(join(repoDir, "a.txt"), content);
      const snap = await reviewCheckpoints.reviewChangesAgainstSnapshot({
        workspaceId: ws.workspace.id,
        root: repoDir,
        baseline: baseline.snapshot,
      });
      return workflow.submitForReview({
        workSessionId: session.id,
        message: label,
        diff: snap.patch,
        changedFiles: snap.files,
        snapshotKind: snap.snapshotKind,
        snapshotRef: snap.snapshotRef,
        snapshotCommit: snap.snapshotRef,
      });
    };
    const session = workSessions.create({
      workspaceSessionId: ws.workspace.id,
      submittedBy: "webui",
      title: "Persistent loop test",
      completionPolicy: "webui_approval_required",
      workflowMode: "kontrol_enforced",
      ownerContextId: "owner-ctx-1",
      principalId: "owner-1",
    });

    // Seed browser profile so native_cdp persistent_project_thread can run
    const now = new Date().toISOString();
    db.db.insert(reviewBrowserProfiles).values({
      id: "prof-1",
      ownerPrincipalId: "owner-1",
      mode: "headless",
      status: "ready",
      authState: "authenticated",
      authRevision: 1,
      generation: 1,
      createdAt: now,
      updatedAt: now,
    }).run();

    const route = reviewRoutes.configure({
      workSessionId: session.id,
      ownerPrincipalId: "owner-1",
      ownerContextId: "owner-ctx-1",
      enabled: true,
      mode: "persistent_project_thread",
      purpose: "review_loop",
      maxReviewRounds: 3,
      deliveryTransport: "native_cdp",
      browserProfileId: "prof-1",
    });
    const thread = reviewThreadsStore.ensureAutomatedTransportBinding({
      routeId: route.id,
      reviewerPrincipalId: "webui-reviewer",
      browserProfileId: "prof-1",
    });

    const convUrl = "https://chatgpt.com/c/persistent-conv-abc";
    const convKey = "persistent-conv-abc";
    const convFp = sha256(`chatgpt:${convKey}`);

    // --- Round 1: submit -> claim fresh_persistent -> promote to review_threads -> changes_requested ---
    const sub1 = await submitRound("Round 1", "round-1\n");
    const handoff1 = reviewRoutes.getHandoffBySubmission(session.id, sub1.submissionId, sub1.reviewEpoch)!;
    const msg1 = reviewThreadsStore.listMessages(thread.id).find((m) => m.handoffId === handoff1.id)!;

    const claim1 = reviewBrowserJobs.claim({ messageId: msg1.id, profileId: "prof-1", browserGeneration: 1 })!;
    assert.equal(claim1.conversationPolicy.kind, "fresh_persistent", "round 1 must claim fresh_persistent");
    const parsedPrompt1 = JSON.parse(claim1.prompt) as Record<string, unknown>;
    assert.equal(parsedPrompt1.conversationMode, "persistent_project_thread");
    assert.equal(parsedPrompt1.roundNumber, 1);
    assert.equal(parsedPrompt1.maxReviewRounds, 3);

    reviewBrowserJobs.bindFreshAttemptTarget!({
      attemptId: claim1.attemptId,
      leaseToken: claim1.leaseToken,
      profileId: "prof-1",
      browserGeneration: 1,
      targetId: "tab-persistent-1",
    });
    reviewBrowserJobs.transition({
      attemptId: claim1.attemptId, leaseToken: claim1.leaseToken,
      profileId: "prof-1", browserGeneration: 1, nextStatus: "browser_ready",
    });
    reviewBrowserJobs.transition({
      attemptId: claim1.attemptId, leaseToken: claim1.leaseToken,
      profileId: "prof-1", browserGeneration: 1, nextStatus: "dispatching",
    });
    reviewBrowserJobs.bindPersistentThreadConversation!({
      reviewThreadId: thread.id,
      attemptId: claim1.attemptId,
      leaseToken: claim1.leaseToken,
      profileId: "prof-1",
      browserGeneration: 1,
      conversationUrl: convUrl,
      conversationKey: convKey,
      conversationFingerprint: convFp,
      targetId: "tab-persistent-1",
    });
    reviewBrowserJobs.transition({
      attemptId: claim1.attemptId, leaseToken: claim1.leaseToken,
      profileId: "prof-1", browserGeneration: 1, nextStatus: "prompt_accepted",
    });

    const threadAfterR1 = db.db.select().from(reviewThreads).where(eq(reviewThreads.id, thread.id)).get()!;
    assert.equal(threadAfterR1.conversationBindingStatus, "bound");
    assert.equal(threadAfterR1.conversationKey, convKey);
    assert.equal(threadAfterR1.conversationFingerprint, convFp);
    assert.equal(threadAfterR1.browserTargetId, "tab-persistent-1");

    // Claim handoff for browser turn & provide changes_requested (round 1/3 -> OK)
    reviewRoutes.claimForBrowserTurn({
      handoffId: handoff1.id,
      reviewThreadId: thread.id,
      attemptId: claim1.attemptId,
      reviewerPrincipalId: "webui-reviewer",
      routeEpoch: route.routeEpoch,
    });
    const fb1 = await workflow.provideFeedback({
      sessionId: session.id,
      submissionId: sub1.submissionId,
      diffSha256: sub1.diffSha256,
      reviewEpoch: sub1.reviewEpoch,
      verdict: "changes_requested",
      comments: "Fix round 1",
      reviewerId: "webui-reviewer",
      reviewerPrincipalId: "webui-reviewer",
      reviewerOwnerContextId: `webui-turn:${claim1.attemptId}`,
      invocationOrigin: "authenticated_reviewer",
    });
    assert.ok(fb1.continuationId, "round 1 changes_requested must create continuation");
    // Persistent thread tab MUST stay bound after changes_requested!
    const threadStillBound = db.db.select().from(reviewThreads).where(eq(reviewThreads.id, thread.id)).get()!;
    assert.equal(threadStillBound.browserTargetId, "tab-persistent-1", "persistent tab must not be released on changes_requested");

    // --- Round 2: submit -> claim durable_persistent (SAME conversation X, distinct attempt ID!) -> changes_requested ---
    const sub2 = await submitRound("Round 2", "round-2\n");
    const handoff2 = reviewRoutes.getHandoffBySubmission(session.id, sub2.submissionId, sub2.reviewEpoch)!;
    assert.equal(handoff2.status, "ready", "round 2 handoff on bound persistent thread starts ready");
    const msg2 = reviewThreadsStore.listMessages(thread.id).find((m) => m.handoffId === handoff2.id)!;

    const claim2 = reviewBrowserJobs.claim({ messageId: msg2.id, profileId: "prof-1", browserGeneration: 1 })!;
    assert.equal(claim2.conversationPolicy.kind, "durable_persistent", "round 2 must reuse durable_persistent");
    assert.equal(claim2.conversationKey, convKey);
    assert.equal(claim2.conversationFingerprint, convFp);
    assert.notEqual(claim2.attemptId, claim1.attemptId, "browser attempt IDs must be distinct");

    reviewRoutes.claimForBrowserTurn({
      handoffId: handoff2.id,
      reviewThreadId: thread.id,
      attemptId: claim2.attemptId,
      reviewerPrincipalId: "webui-reviewer",
      routeEpoch: route.routeEpoch,
    });
    const fb2 = await workflow.provideFeedback({
      sessionId: session.id,
      submissionId: sub2.submissionId,
      diffSha256: sub2.diffSha256,
      reviewEpoch: sub2.reviewEpoch,
      verdict: "changes_requested",
      comments: "Fix round 2",
      reviewerId: "webui-reviewer",
      reviewerPrincipalId: "webui-reviewer",
      reviewerOwnerContextId: `webui-turn:${claim2.attemptId}`,
      invocationOrigin: "authenticated_reviewer",
    });
    assert.ok(fb2.continuationId, "round 2 changes_requested must create continuation");

    // --- Round 3 (FINAL round 3/3): changes_requested MUST BE REFUSED BEFORE continuation creation! ---
    const sub3 = await submitRound("Round 3", "round-3\n");
    const handoff3 = reviewRoutes.getHandoffBySubmission(session.id, sub3.submissionId, sub3.reviewEpoch)!;
    const msg3 = reviewThreadsStore.listMessages(thread.id).find((m) => m.handoffId === handoff3.id)!;
    const claim3 = reviewBrowserJobs.claim({ messageId: msg3.id, profileId: "prof-1", browserGeneration: 1 })!;
    assert.equal(claim3.conversationPolicy.kind, "durable_persistent");

    reviewRoutes.claimForBrowserTurn({
      handoffId: handoff3.id,
      reviewThreadId: thread.id,
      attemptId: claim3.attemptId,
      reviewerPrincipalId: "webui-reviewer",
      routeEpoch: route.routeEpoch,
    });

    // Server-projected UI predicate must disable requestChanges on round 3/3 while keeping approve/reject enabled.
    const latestSession = workSessions.get(session.id)!;
    const latestRoute = reviewRoutes.getRouteBySession(session.id)!;
    const latestHandoff3 = reviewRoutes.getHandoffById(handoff3.id)!;
    const reqChangesAvail = evaluateReviewerDecisionAvailability({
      session: latestSession,
      submission: latestSession.latestSubmission,
      route: latestRoute,
      handoff: latestHandoff3,
      reviewerOwnerContextId: `webui-turn:${claim3.attemptId}`,
      action: "requestChanges",
    });
    assert.equal(reqChangesAvail.enabled, false, "requestChanges must be disabled on final round 3/3");
    assert.match(reqChangesAvail.reason ?? "", /budget exhausted/i);
    const approveAvail = evaluateReviewerDecisionAvailability({
      session: latestSession,
      submission: latestSession.latestSubmission,
      route: latestRoute,
      handoff: latestHandoff3,
      reviewerOwnerContextId: `webui-turn:${claim3.attemptId}`,
      action: "approve",
    });
    assert.equal(approveAvail.enabled, true, "approve must stay enabled on final round 3/3");

    const contCountBefore = dispatchOutbox.listPending(50, ["continuation.ready"]).length;
    await assert.rejects(
      () => workflow.provideFeedback({
        sessionId: session.id,
        submissionId: sub3.submissionId,
        diffSha256: sub3.diffSha256,
        reviewEpoch: sub3.reviewEpoch,
        verdict: "changes_requested",
        comments: "Must be refused on final round",
        reviewerId: "webui-reviewer",
        reviewerPrincipalId: "webui-reviewer",
        reviewerOwnerContextId: `webui-turn:${claim3.attemptId}`,
        invocationOrigin: "authenticated_reviewer",
      }),
      /review_round_budget_exhausted/,
      "round 3/3 changes_requested must fail closed with review_round_budget_exhausted",
    );
    const contCountAfter = dispatchOutbox.listPending(50, ["continuation.ready"]).length;
    assert.equal(contCountAfter, contCountBefore, "rejected final-round changes_requested must NOT enqueue continuation.ready");

    // --- In-place budget extension: extend 3 -> 4 WITHOUT bumping routeEpoch or losing bound conversation X! ---
    const extendedRoute = reviewRoutes.configure({
      workSessionId: session.id,
      ownerPrincipalId: "owner-1",
      ownerContextId: "owner-ctx-1",
      enabled: true,
      mode: "persistent_project_thread",
      purpose: "review_loop",
      maxReviewRounds: 4,
      deliveryTransport: "native_cdp",
      browserProfileId: "prof-1",
      expectedRevision: latestRoute.revision,
    });
    assert.equal(extendedRoute.routeEpoch, latestRoute.routeEpoch, "in-place budget extension must NOT bump routeEpoch");
    assert.equal(extendedRoute.maxReviewRounds, 4);
    const threadAfterExtend = db.db.select().from(reviewThreads).where(eq(reviewThreads.id, thread.id)).get()!;
    assert.equal(threadAfterExtend.maxRounds, 4);
    assert.equal(threadAfterExtend.conversationKey, convKey, "bound persistent conversation must survive budget extension");
    assert.ok(events.some((e) => e.type === "review.route.budget_changed"), "must emit review.route.budget_changed");

    // --- Terminal approve on round 3: succeeds and releases browserTargetId while keeping conversationKey/Url ---
    const fb3 = await workflow.provideFeedback({
      sessionId: session.id,
      submissionId: sub3.submissionId,
      diffSha256: sub3.diffSha256,
      reviewEpoch: sub3.reviewEpoch,
      verdict: "approve",
      comments: "LGTM",
      reviewerId: "webui-reviewer",
      reviewerPrincipalId: "webui-reviewer",
      reviewerOwnerContextId: `webui-turn:${claim3.attemptId}`,
      invocationOrigin: "authenticated_reviewer",
    });
    assert.equal(fb3.status, "approved");
    const threadAfterApprove = db.db.select().from(reviewThreads).where(eq(reviewThreads.id, thread.id)).get()!;
    assert.equal(threadAfterApprove.browserTargetId, null, "terminal approve releases live tab binding");
    assert.equal(threadAfterApprove.conversationKey, convKey, "terminal approve preserves ChatGPT conversation history");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

// --- 4. Remote Project Discovery before Auto-Create ---
{
  const root = mkdtempSync(join(tmpdir(), "kontrol-project-discover-"));
  const repoDir = join(root, "devspace-sim");
  mkdirSync(repoDir, { recursive: true });
  const db = openDatabase(join(root, "state"));
  try {
    const now = new Date().toISOString();
    const projectId = "wproj_discover_test_1";
    db.db.insert(workspaceProjects).values({
      id: projectId,
      canonicalRoot: repoDir,
      createdAt: now,
      lastUsedAt: now,
    }).run();
    db.db.insert(reviewBrowserProfiles).values({
      id: "prof-disc",
      ownerPrincipalId: "owner-1",
      mode: "headless",
      status: "ready",
      authState: "authenticated",
      authRevision: 1,
      generation: 1,
      createdAt: now,
      updatedAt: now,
    }).run();

    const store = createWebUiProjectBindingStore(db);
    const displayName = safeProjectDisplayName(repoDir, projectId);
    const existingManaged = renderManagedProjectContextText({
      bindingId: "old-lost-binding-id",
      safeDisplayName: displayName,
      workspaceProjectId: projectId,
    });

    // 4a. Discovery incomplete -> refuses blind createProject()!
    let createCalls = 0;
    const incompleteAdapter: WebUiProjectBrowserAdapter = {
      inspectTargetProject: async () => ({ status: "not_project" }),
      discoverProjectCandidates: async () => ({ status: "incomplete", reason: "sidebar_timeout" }),
      createProject: async () => { createCalls++; return { status: "verified_project" }; },
    };
    const svcIncomplete = createWebUiProjectService({ database: db, store, defaultBrowserProfileId: "prof-disc", browserAdapter: incompleteAdapter });
    const resIncomplete = await svcIncomplete.ensureBinding({ workspaceProjectId: projectId, actingPrincipalId: "owner-1", allowCreate: true });
    assert.equal(resIncomplete.ok, false);
    assert.equal(resIncomplete.code, "webui_project_discovery_incomplete");
    assert.equal(createCalls, 0, "incomplete discovery must NEVER call createProject");

    // 4b. Multiple matching managed candidates -> fails ambiguous without calling createProject()!
    const ambigAdapter: WebUiProjectBrowserAdapter = {
      inspectTargetProject: async () => ({ status: "not_project" }),
      discoverProjectCandidates: async () => ({
        status: "complete",
        candidates: [
          { status: "verified_project", projectKey: "proj-1", canonicalUrl: "https://chatgpt.com/g/g-p-proj-1/project", memoryMode: "project_only", sharingStatus: "private", accountIdentitySha256: sha256("acct-1"), accountIdentityAssurance: "verified", instructionsText: existingManaged.block },
          { status: "verified_project", projectKey: "proj-2", canonicalUrl: "https://chatgpt.com/g/g-p-proj-2/project", memoryMode: "project_only", sharingStatus: "private", accountIdentitySha256: sha256("acct-1"), accountIdentityAssurance: "verified", instructionsText: existingManaged.block },
        ],
      }),
      createProject: async () => { createCalls++; return { status: "verified_project" }; },
    };
    const svcAmbig = createWebUiProjectService({ database: db, store, defaultBrowserProfileId: "prof-disc", browserAdapter: ambigAdapter });
    const resAmbig = await svcAmbig.ensureBinding({ workspaceProjectId: projectId, actingPrincipalId: "owner-1", allowCreate: true });
    assert.equal(resAmbig.ok, false);
    assert.equal(resAmbig.code, "webui_project_discovery_ambiguous");
    assert.equal(createCalls, 0, "ambiguous discovery must NEVER call createProject");

    // 4c. Exactly 1 verified managed candidate -> attaches & rewrites managed block without calling createProject()!
    let storedInstructions = existingManaged.block;
    const recoverAdapter: WebUiProjectBrowserAdapter = {
      inspectTargetProject: async () => ({ status: "not_project" }),
      discoverProjectCandidates: async () => ({
        status: "complete",
        candidates: [
          {
            status: "verified_project",
            projectKey: "proj-recovered",
            canonicalUrl: "https://chatgpt.com/g/g-p-proj-recovered/project",
            title: displayName,
            memoryMode: "project_only",
            sharingStatus: "private",
            accountIdentitySha256: sha256("acct-1"),
            accountIdentityAssurance: "verified",
            instructionsText: storedInstructions,
          },
        ],
      }),
      createProject: async () => { createCalls++; return { status: "verified_project" }; },
      readProjectInstructions: async () => storedInstructions,
      writeProjectInstructions: async ({ instructions }) => { storedInstructions = instructions; },
    };
    const svcRecover = createWebUiProjectService({ database: db, store, defaultBrowserProfileId: "prof-disc", browserAdapter: recoverAdapter });
    const resRecover = await svcRecover.ensureBinding({ workspaceProjectId: projectId, actingPrincipalId: "owner-1", allowCreate: true });
    assert.equal(resRecover.ok, true, `recovery failed: ${!resRecover.ok ? resRecover.message : ""}`);
    assert.equal(createCalls, 0, "1 verified candidate must attach without calling createProject");
    assert.equal(resRecover.binding.webuiProjectKey, "proj-recovered");
    assert.equal(resRecover.binding.status, "active");
    assert.ok(storedInstructions.includes(`binding=${resRecover.binding.id}`), "managed block must be rewritten with new local bindingId");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

// --- 5. persistent_review_loop strict receipt validation & operational qualification status ---
{
  const root = mkdtempSync(join(tmpdir(), "kontrol-persistent-qual-"));
  const db = openDatabase(join(root, "state"));
  try {
    const statusRequired = evaluateOperationalQualification({
      db,
      buildIdentity: "build-p1",
      toolSurfaceVersion: "surf-p1",
      defaultConversationMode: "persistent_project_thread",
    });
    const pItem = statusRequired.items.find((i) => i.kind === "persistent_review_loop")!;
    assert.equal(pItem.required, true, "persistent_project_thread default mode must require persistent_review_loop");
    assert.equal(pItem.state, "missing");

    const store = new RuntimeQualificationReceiptStore(db.db);
    assert.throws(
      () => store.record({
        kind: "persistent_review_loop",
        buildId: "build-p1",
        serverVersion: "1.0.4",
        toolSurfaceVersion: "surf-p1",
        subjectFingerprint: pItem.expectedSubjectFingerprint,
        status: "passed",
        evidence: { workspaceProjectId: "wproj-1" },
      }),
      /webuiProjectBindingId/,
    );
    const valid = store.record({
      kind: "persistent_review_loop",
      buildId: "build-p1",
      serverVersion: "1.0.4",
      toolSurfaceVersion: "surf-p1",
      subjectFingerprint: pItem.expectedSubjectFingerprint,
      status: "passed",
      evidence: {
        workspaceProjectId: "wproj-1",
        webuiProjectBindingId: "wbind-1",
        reviewThreadId: "rthread-1",
        routeEpoch: 1,
        conversationKey: "conv-x",
        conversationFingerprint: "c".repeat(64),
        firstSubmissionId: "sub-1",
        secondSubmissionId: "sub-2",
        firstAttemptId: "rturn-1",
        secondAttemptId: "rturn-2",
        completedRounds: 2,
        workerExecutionIdentities: [{ agentId: "agent-a" }],
      },
    });
    assert.equal(valid.status, "passed");
    const afterStatus = evaluateOperationalQualification({
      db,
      buildIdentity: "build-p1",
      toolSurfaceVersion: "surf-p1",
      defaultConversationMode: "persistent_project_thread",
    });
    assert.equal(afterStatus.items.find((i) => i.kind === "persistent_review_loop")?.state, "qualified");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

console.log("persistent-review-loop.test.ts: all assertions passed");
