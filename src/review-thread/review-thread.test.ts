import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { openDatabase } from "../db/client.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewThreadStore } from "./thread-store.js";
import { createReviewPacket } from "./review-packet.js";
import { createReviewerJobStore } from "./reviewer-job-store.js";
import { createAgentMessageManager } from "../agent-messages.js";
import { reviewThreads as reviewThreadsTable } from "../db/schema.js";

const oversizedText = "🌲".repeat(20_000);
const boundedPacket = createReviewPacket({
  session: { id: "session-large", title: oversizedText } as any,
  submission: {
    id: "submission-large", submissionNumber: 1, reviewEpoch: 1, status: "pending",
    summaryJson: JSON.stringify({ summary: oversizedText }), message: oversizedText,
    diffSha256: "a".repeat(64), snapshotKind: "git", snapshotRef: oversizedText,
    files: Array.from({ length: 100 }, () => ({ path: oversizedText, additions: 1, removals: 1 })),
    coverage: { backend: "git", uncoveredPaths: Array(100).fill(oversizedText), reasons: Array(100).fill(oversizedText) },
  } as any,
  roundNumber: 1,
  objective: oversizedText,
  mission: {
    mission: { objective: oversizedText },
    criteria: Array.from({ length: 100 }, () => ({ id: oversizedText, description: oversizedText, verificationType: oversizedText })),
    evidence: Array.from({ length: 100 }, () => ({ type: oversizedText, source: oversizedText, summary: oversizedText })),
    findings: Array.from({ length: 100 }, () => ({ severity: oversizedText, description: oversizedText, requiredAction: oversizedText })),
  },
  priorFeedback: Array.from({ length: 100 }, () => ({ submissionId: oversizedText, verdict: oversizedText, comments: oversizedText, requiredActions: [oversizedText], createdAt: oversizedText })),
});
assert.ok(Buffer.byteLength(JSON.stringify(boundedPacket), "utf8") <= 32 * 1024, "review packet stays within the host-message byte budget");
assert.equal(boundedPacket.truncated, true, "the packet marks omitted content explicitly");

const root = await mkdtemp(join(tmpdir(), "kontrol-review-thread-test-"));
try {
  const db = openDatabase(root);
  db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, '/tmp', 'active', 'checkout', 'false', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')").run("ws-thread");
  db.sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, status, created_at, updated_at) values (?, 'ws-thread', 'owner', 'in_progress', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')").run("session-thread");
  const routes = createReviewRouteStore(db);
  const threads = createReviewThreadStore(db);
  const route = routes.configure({
    workSessionId: "session-thread", ownerPrincipalId: "owner", ownerContextId: "owner-context",
    enabled: true, mode: "isolated_review", maxReviewRounds: 3,
    deliveryTransport: "native_cdp", browserProfileId: "profile-thread",
  });
  const makeHandoff = (round: number) => routes.createHandoff({
    routeId: route.id, workSessionId: "session-thread", submissionId: `submission-${round}`,
    reviewEpoch: round, snapshotKind: "git", snapshotRef: `snapshot-${round}`,
    diffSha256: `hash-${round}`, roundNumber: round,
  });

  const first = makeHandoff(1);
  const immutablePacketJson = JSON.stringify({ version: 1, packetSha256: "packet-1", requestedDecision: "review submission-1" });
  routes.setReviewPacket({ handoffId: first.id, payloadJson: immutablePacketJson, payloadSha256: createHash("sha256").update(immutablePacketJson).digest("hex") });
  const changedRetryJson = JSON.stringify({ version: 1, packetSha256: "packet-recomputed", requestedDecision: "changed retry" });
  routes.setReviewPacket({ handoffId: first.id, payloadJson: changedRetryJson, payloadSha256: createHash("sha256").update(changedRetryJson).digest("hex") });
  assert.deepEqual(routes.getReviewPacketByHandoff(first.id), JSON.parse(immutablePacketJson), "retry cannot replace the prepared immutable reviewer packet");
  const pendingThread = threads.getForRoute(route.id, route.routeEpoch)!;
  assert.equal(pendingThread.status, "pending_activation");
  assert.equal(threads.listMessages(pendingThread.id).length, 1);
  // A route status change must not fabricate an active thread binding when none
  // exists: with no reviewer principal/context yet, the thread stays
  // `pending_activation` instead of being promoted to a ready-but-unbound state.
  threads.setRouteStatus(route.id, route.routeEpoch, "active");
  assert.equal(threads.getForRoute(route.id, route.routeEpoch)?.status, "pending_activation",
    "setRouteStatus preserves pending_activation until a real reviewer binding exists");
  threads.setRouteStatus(route.id, route.routeEpoch, "paused");
  assert.equal(threads.getForRoute(route.id, route.routeEpoch)?.status, "pending_activation",
    "pausing an unbound thread also leaves it pending_activation");

  const activation = threads.createActivation({ routeId: route.id, ownerPrincipalId: "owner", reviewerPrincipalId: "reviewer" });
  const storedGrant = db.sqlite.prepare("select activation_secret_sha256 from review_thread_activations where thread_id = ?").get(pendingThread.id) as { activation_secret_sha256: string };
  assert.notEqual(storedGrant.activation_secret_sha256, activation.activationSecret, "only the activation-secret hash is persisted");
  assert.throws(() => threads.activate({ activationSecret: activation.activationSecret, principalId: "impostor", contextId: "review-context" }), /invalid|expired|consumed/i);
  const activeThread = threads.activate({
    activationSecret: activation.activationSecret, principalId: "reviewer", contextId: "fresh-review-context",
    hostKind: "chatgpt", hostConversationId: "operator-supplied-chat-id",
  });
  assert.equal(activeThread.id, pendingThread.id);
  assert.equal(activeThread.status, "active");
  assert.equal(activeThread.hostBindingVerified, false);
  assert.throws(() => threads.activate({ activationSecret: activation.activationSecret, principalId: "reviewer", contextId: "fresh-review-context" }), /invalid|expired|consumed/i);

  // A worker clarification wakes a pinned-conversation WebUI thread as an
  // advisory message, and only the durable agent reply settles that browser turn.
  db.sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, status, created_at, updated_at) values (?, 'ws-thread', 'owner', 'in_progress', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')").run("session-thread-pinned");
  const pinnedRoute = routes.configure({
    workSessionId: "session-thread-pinned", ownerPrincipalId: "owner", ownerContextId: "owner-context",
    enabled: true, mode: "pinned_conversation", maxReviewRounds: 3,
    deliveryTransport: "native_cdp", browserProfileId: "profile-thread",
  });
  const pinnedActivation = threads.createActivation({ routeId: pinnedRoute.id, ownerPrincipalId: "owner", reviewerPrincipalId: "reviewer" });
  const pinnedThread = threads.activate({
    activationSecret: pinnedActivation.activationSecret, principalId: "reviewer", contextId: "owner-context",
    hostKind: "chatgpt", hostConversationId: "operator-supplied-chat-id",
  });
  db.db.update(reviewThreadsTable).set({
    browserProfileId: "profile-thread", browserGeneration: 7, browserTargetId: "tab-thread",
    browserCdpSessionId: "cdp-thread", conversationUrl: "https://chatgpt.com/c/conversation_thread1",
    conversationKey: "conversation_thread1", conversationFingerprint: "f".repeat(64),
    conversationBindingRevision: 1, conversationBindingStatus: "bound", conversationBindingAssurance: "browser_observed",
  }).where(eq(reviewThreadsTable.id, pinnedThread.id)).run();
  const agentMessages = createAgentMessageManager(db);
  const question = agentMessages.post({ workSessionId: "session-thread-pinned", kind: "clarification_request", title: "Choose target", body: "Should the change target staging or production?" });
  const queuedQuestion = threads.queueAgentMessage({
    threadId: pinnedThread.id, agentMessageId: question.id, kind: "clarification_request", title: question.title, body: question.body,
  })!;
  assert.equal(queuedQuestion.kind, "agent_message");
  assert.equal(threads.queueAgentMessage({ threadId: pinnedThread.id, agentMessageId: question.id, kind: "clarification_request" })?.id, queuedQuestion.id,
    "repeated wake creation reuses the same immutable browser message");
  const browserJobs = createReviewerJobStore(db);
  const consultation = browserJobs.claim({ messageId: queuedQuestion.id, profileId: "profile-thread", browserGeneration: 7 });
  assert.ok(consultation);
  assert.equal(consultation.conversationPolicy.kind, "pinned");
  assert.match(consultation.prompt, /kontrol\.webui-agent-message\.v1/);
  assert.match(consultation.prompt, new RegExp(question.id));
  browserJobs.transition({ attemptId: consultation.attemptId, leaseToken: consultation.leaseToken, profileId: "profile-thread", browserGeneration: 7, nextStatus: "browser_ready" });
  browserJobs.transition({ attemptId: consultation.attemptId, leaseToken: consultation.leaseToken, profileId: "profile-thread", browserGeneration: 7, nextStatus: "dispatching" });
  browserJobs.transition({ attemptId: consultation.attemptId, leaseToken: consultation.leaseToken, profileId: "profile-thread", browserGeneration: 7, nextStatus: "prompt_accepted" });
  const acceptedReply = agentMessages.acceptReply({ messageId: question.id, workSessionId: "session-thread-pinned", body: "Use staging.", reviewerPrincipalId: "reviewer" });
  assert.equal(acceptedReply.created, true);
  browserJobs.settleForAgentMessage({ agentMessageId: question.id, routeEpoch: pinnedRoute.routeEpoch });
  assert.equal(browserJobs.getActiveForThread(pinnedThread.id), undefined, "accepted reviewer reply settles the browser wake without a verdict");
  assert.equal(threads.listMessages(pinnedThread.id).find((message) => message.id === queuedQuestion.id)?.status, "settled");

  const preDispatchQuestion = agentMessages.post({ workSessionId: "session-thread-pinned", kind: "clarification_request", title: "Pre-dispatch recovery", body: "Recover safely." });
  const preDispatchMessage = threads.queueAgentMessage({ threadId: pinnedThread.id, agentMessageId: preDispatchQuestion.id, kind: "clarification_request", title: preDispatchQuestion.title, body: preDispatchQuestion.body })!;
  const preDispatchClaim = browserJobs.claim({ messageId: preDispatchMessage.id, profileId: "profile-thread", browserGeneration: 7 })!;
  assert.equal(preDispatchClaim.bindingRevision, 1, "the durable browser claim captures the selected conversation-binding revision");
  db.db.update(reviewThreadsTable).set({ conversationBindingRevision: 2, revision: pinnedThread.revision + 1 })
    .where(eq(reviewThreadsTable.id, pinnedThread.id)).run();
  assert.throws(() => browserJobs.transition({
    attemptId: preDispatchClaim.attemptId, leaseToken: preDispatchClaim.leaseToken,
    profileId: "profile-thread", browserGeneration: 7, nextStatus: "browser_ready",
  }), /binding revision/i, "an old queued turn is fenced after the same conversation is rebound at a new revision");
  db.sqlite.prepare("update review_browser_turns set lease_expires_at = ? where id = ?").run("2000-01-01T00:00:00.000Z", preDispatchClaim.attemptId);
  const safeRecovery = browserJobs.reconcileExpiredAttempts({ now: new Date().toISOString(), limit: 100 });
  assert.equal(safeRecovery.reconciled, 1, "an expired attempt before dispatch is safely requeued");
  assert.equal(threads.listMessages(pinnedThread.id).find((message) => message.id === preDispatchMessage.id)?.status, "queued");
  const observedClaim = browserJobs.claim({ messageId: preDispatchMessage.id, profileId: "profile-thread", browserGeneration: 7 })!;
  assert.equal(observedClaim.bindingRevision, 2, "a fresh attempt binds to the new durable conversation revision");
  for (const nextStatus of ["browser_ready", "dispatching", "prompt_accepted", "model_generating"] as const) {
    browserJobs.transition({ attemptId: observedClaim.attemptId, leaseToken: observedClaim.leaseToken, profileId: "profile-thread", browserGeneration: 7, nextStatus });
  }
  const generatingAttempt = browserJobs.getActiveForThread(pinnedThread.id)!;
  assert.ok(generatingAttempt.generationStartedAt, "observed generation start is durably timestamped");
  assert.equal(generatingAttempt.generationStartedObservationId, `${observedClaim.attemptId}:chatgpt-dom:start`);
  // Partial-response observations are idempotent, monotonic, lease-fenced evidence.
  const partialInput = {
    attemptId: observedClaim.attemptId, leaseToken: observedClaim.leaseToken,
    profileId: "profile-thread", browserGeneration: 7,
    textPrefix: "partial analysis in progress", textSha256: createHash("sha256").update("partial analysis in progress").digest("hex"),
    provenance: "chatgpt-dom",
  };
  const firstPartial = browserJobs.recordPartialObservation(partialInput);
  assert.equal(firstPartial.changed, true, "the first partial observation for an attempt persists");
  assert.equal(firstPartial.seq, 1, "partial sequences start at one per attempt");
  const samePartial = browserJobs.recordPartialObservation(partialInput);
  assert.equal(samePartial.changed, false, "an identical retransmission is idempotent, not a new observation");
  assert.equal(samePartial.seq, 1, "idempotent retransmission keeps the sequence");
  const grownPartial = browserJobs.recordPartialObservation({ ...partialInput, textPrefix: "partial analysis in progress, continued", textSha256: createHash("sha256").update("partial analysis in progress, continued").digest("hex") });
  assert.equal(grownPartial.changed, true);
  assert.equal(grownPartial.seq, 2, "grown text advances the monotonic sequence");
  assert.ok(browserJobs.getActiveForThread(pinnedThread.id)?.lastProgressAt, "progress observations refresh the attempt liveness timestamp");
  assert.throws(() => browserJobs.recordPartialObservation({ ...partialInput, leaseToken: "lease-forged" }), /lease|fenced/i,
    "a forged lease cannot plant partial observations");
  assert.throws(() => browserJobs.recordPartialObservation({ ...partialInput, textPrefix: "x".repeat(4001), textSha256: createHash("sha256").update("x".repeat(4001)).digest("hex") }), /bound/i,
    "oversized partial text is rejected before persistence");
  assert.throws(() => browserJobs.recordPartialObservation({ ...partialInput, textPrefix: "tampered", textSha256: partialInput.textSha256 }), /digest|match/i,
    "a digest that does not cover the persisted prefix is rejected");
  browserJobs.transition({ attemptId: observedClaim.attemptId, leaseToken: observedClaim.leaseToken, profileId: "profile-thread", browserGeneration: 7, nextStatus: "generation_finished" });
  db.sqlite.prepare("update review_browser_turns set lease_expires_at = ? where id = ?").run("2000-01-01T00:00:00.000Z", observedClaim.attemptId);
  const finishedRecovery = browserJobs.reconcileExpiredAttempts({ now: new Date().toISOString(), limit: 100 });
  assert.equal(finishedRecovery.reconciled, 1,
    "a restart after the durable generation-finished observation advances without another browser send");
  const finishedAttempt = browserJobs.getActiveForThread(pinnedThread.id)!;
  assert.equal(finishedAttempt.status, "awaiting_feedback");
  assert.ok(finishedAttempt.generationFinishedAt, "observed generation finish is durably timestamped");
  assert.equal(finishedAttempt.generationFinishedObservationId, `${observedClaim.attemptId}:chatgpt-dom:finish`);
  agentMessages.acceptReply({ messageId: preDispatchQuestion.id, workSessionId: "session-thread-pinned", body: "Proceed.", reviewerPrincipalId: "reviewer" });
  browserJobs.settleForAgentMessage({ agentMessageId: preDispatchQuestion.id, routeEpoch: pinnedRoute.routeEpoch });

  const postBoundaryQuestion = agentMessages.post({ workSessionId: "session-thread-pinned", kind: "clarification_request", title: "Post-boundary recovery", body: "Do not resend." });
  const postBoundaryMessage = threads.queueAgentMessage({ threadId: pinnedThread.id, agentMessageId: postBoundaryQuestion.id, kind: "clarification_request", title: postBoundaryQuestion.title, body: postBoundaryQuestion.body })!;
  const postBoundaryClaim = browserJobs.claim({ messageId: postBoundaryMessage.id, profileId: "profile-thread", browserGeneration: 7 })!;
  browserJobs.transition({ attemptId: postBoundaryClaim.attemptId, leaseToken: postBoundaryClaim.leaseToken, profileId: "profile-thread", browserGeneration: 7, nextStatus: "browser_ready" });
  browserJobs.transition({ attemptId: postBoundaryClaim.attemptId, leaseToken: postBoundaryClaim.leaseToken, profileId: "profile-thread", browserGeneration: 7, nextStatus: "dispatching" });
  db.sqlite.prepare("update review_browser_turns set lease_expires_at = ? where id = ?").run("2000-01-01T00:00:00.000Z", postBoundaryClaim.attemptId);
  const uncertainRecovery = browserJobs.reconcileExpiredAttempts({ now: new Date().toISOString(), limit: 100 });
  assert.equal(uncertainRecovery.uncertain, 1, "an expired attempt after the dispatch boundary remains explicitly uncertain");
  assert.equal(browserJobs.getActiveForThread(pinnedThread.id)?.status, "uncertain", "uncertain delivery retains the thread fence");
  assert.equal(browserJobs.claim({ messageId: postBoundaryMessage.id, profileId: "profile-thread", browserGeneration: 7 }), undefined,
    "an uncertain attempt cannot be cleared by claiming the same message again");
  db.sqlite.prepare("update review_browser_turns set binding_revision = null where id = ?").run(postBoundaryClaim.attemptId);
  const resolution = browserJobs.resolveUncertainAttemptForRetry({
    attemptId: postBoundaryClaim.attemptId, reviewThreadId: pinnedThread.id, routeEpoch: pinnedRoute.routeEpoch,
    reviewerPrincipalId: "reviewer", confirmPromptAbsent: true,
    inspectionEvidence: "I inspected the bound conversation and confirmed the exact prompt is absent.",
  });
  assert.equal(threads.listMessages(pinnedThread.id).find((message) => message.id === postBoundaryMessage.id)?.status, "queued",
    "authenticated exact-conversation inspection can recover a legacy uncertain row without a stored binding revision");
  assert.equal(browserJobs.getActiveForThread(pinnedThread.id), undefined, "operator resolution releases the thread fence transactionally");
  assert.match(resolution.resolutionSha256, /^[a-f0-9]{64}$/);
  const resolutionReceipt = db.sqlite.prepare("select reviewer_principal_id, resolution, evidence_sha256 from review_browser_turn_resolutions where attempt_id = ?")
    .get(postBoundaryClaim.attemptId) as { reviewer_principal_id: string; resolution: string; evidence_sha256: string };
  assert.deepEqual(resolutionReceipt, {
    reviewer_principal_id: "reviewer", resolution: "confirmed_prompt_absent_requeue", evidence_sha256: resolution.resolutionSha256,
  }, "recovery records the reviewer identity and hashes, not the freeform inspection note");
  assert.ok(browserJobs.claim({ messageId: postBoundaryMessage.id, profileId: "profile-thread", browserGeneration: 7 }),
    "a replacement attempt is allowed only after the durable reviewer recovery receipt");

  // A genuinely terminal reviewer failure is an explicit reviewer decision
  // with structured outcome evidence, never an automatic timeout.
  const terminalQuestion = agentMessages.post({ workSessionId: "session-thread-pinned", kind: "clarification_request", title: "Terminal recovery", body: "Declare unrecoverable." });
  const terminalMessage = threads.queueAgentMessage({ threadId: pinnedThread.id, agentMessageId: terminalQuestion.id, kind: "clarification_request", title: terminalQuestion.title, body: terminalQuestion.body })!;
  // The replacement attempt above still owns the thread fence; expire it so
  // the terminal scenario starts from a clean, requeued message.
  const replacementAttempt = browserJobs.getActiveForThread(pinnedThread.id)!;
  db.sqlite.prepare("update review_browser_turns set lease_expires_at = ? where id = ?").run("2000-01-01T00:00:00.000Z", replacementAttempt.id);
  browserJobs.reconcileExpiredAttempts({ now: new Date().toISOString(), limit: 100 });
  const terminalClaim = browserJobs.claim({ messageId: terminalMessage.id, profileId: "profile-thread", browserGeneration: 7 })!;
  const terminalInput = {
    attemptId: terminalClaim.attemptId, reviewThreadId: pinnedThread.id, routeEpoch: pinnedRoute.routeEpoch,
    reviewerPrincipalId: "reviewer", classification: "reviewer_unrecoverable" as const, reasonCode: "authentication_unrecoverable",
    inspectionEvidence: "I inspected the exact bound conversation; reviewer authentication is lost and no safe recovery remains.",
  };
  assert.throws(() => browserJobs.recordTerminalOutcome(terminalInput), /lease|active|owner/i,
    "an attempt with a live dispatch lease cannot be declared terminal");
  for (const nextStatus of ["browser_ready", "dispatching", "prompt_accepted", "model_generating"] as const) {
    browserJobs.transition({ attemptId: terminalClaim.attemptId, leaseToken: terminalClaim.leaseToken, profileId: "profile-thread", browserGeneration: 7, nextStatus });
  }
  const terminalPartialText = "partial verdict draft";
  browserJobs.recordPartialObservation({
    attemptId: terminalClaim.attemptId, leaseToken: terminalClaim.leaseToken,
    profileId: "profile-thread", browserGeneration: 7,
    textPrefix: terminalPartialText, textSha256: createHash("sha256").update(terminalPartialText).digest("hex"),
    provenance: "chatgpt-dom",
  });
  db.sqlite.prepare("update review_browser_turns set lease_expires_at = ? where id = ?").run("2000-01-01T00:00:00.000Z", terminalClaim.attemptId);
  assert.throws(() => browserJobs.recordTerminalOutcome({ ...terminalInput, reviewerPrincipalId: "impostor" }), /reviewer|principal|authority|bound/i,
    "a worker cannot declare its own review terminal");
  const terminalOutcome = browserJobs.recordTerminalOutcome(terminalInput);
  assert.equal(terminalOutcome.classification, "reviewer_unrecoverable");
  assert.match(terminalOutcome.evidenceSha256, /^[a-f0-9]{64}$/, "the terminal outcome commits to hashed inspection evidence");
  assert.equal(terminalOutcome.partialSeq, 1, "the terminal outcome binds the latest preserved partial evidence");
  assert.equal(terminalOutcome.partialComplete, false, "preserved partial text is never presented as complete");
  assert.ok(terminalOutcome.lastProgressAt, "the terminal outcome carries the last observed progress timestamp");
  assert.equal(browserJobs.getActiveForThread(pinnedThread.id), undefined, "a terminal attempt releases the thread fence");
  assert.equal(threads.listMessages(pinnedThread.id).find((message) => message.id === terminalMessage.id)?.status, "failed",
    "the terminal outcome marks the reviewer message failed so workers never wait on it again");
  const terminalReceipt = db.sqlite.prepare("select reviewer_principal_id, resolution, evidence_sha256 from review_browser_turn_resolutions where attempt_id = ?")
    .get(terminalClaim.attemptId) as { reviewer_principal_id: string; resolution: string; evidence_sha256: string };
  assert.deepEqual(terminalReceipt, {
    reviewer_principal_id: "reviewer", resolution: "reviewer_unrecoverable", evidence_sha256: terminalOutcome.evidenceSha256,
  }, "terminal recovery records the reviewer identity and hashes, not the freeform inspection note");
  assert.throws(() => browserJobs.recordTerminalOutcome(terminalInput), /terminal|failed|reconciled|unavailable/i,
    "a terminal attempt cannot be declared terminal twice");
  assert.throws(() => browserJobs.resolveUncertainAttemptForRetry({
    attemptId: terminalClaim.attemptId, reviewThreadId: pinnedThread.id, routeEpoch: pinnedRoute.routeEpoch,
    reviewerPrincipalId: "reviewer", confirmPromptAbsent: true,
    inspectionEvidence: "A recovery receipt must never resurrect a terminal attempt.",
  }), /unavailable|reconciled|terminal|failed/i,
    "the recovery path cannot resurrect a terminal attempt");
  const terminalRecord = browserJobs.getTerminalOutcome({ reviewThreadId: pinnedThread.id })!;
  assert.equal(terminalRecord.attemptId, terminalClaim.attemptId);
  assert.equal(terminalRecord.classification, "reviewer_unrecoverable");
  assert.equal(terminalRecord.reasonCode, "authentication_unrecoverable", "the worker-visible outcome carries the verified reason");
  assert.equal(terminalRecord.reviewerPrincipalId, "reviewer");
  assert.equal(terminalRecord.attemptState, "failed");
  assert.equal(terminalRecord.partialSeq, 1);
  assert.equal(terminalRecord.partialPrefix, terminalPartialText, "the worker-visible outcome carries the preserved partial text");
  assert.equal(terminalRecord.partialComplete, false, "preserved partial text is never presented as complete");
  assert.equal(browserJobs.getTerminalOutcome({ reviewThreadId: "thread-unknown" }), undefined,
    "threads without a terminal outcome expose none");

  const claimed = routes.claimHandoff({
    handoffId: first.id, expectedRevision: first.revision, principalId: "reviewer",
    ownerContextId: "fresh-review-context", reviewThreadId: activeThread.id,
  });
  assert.equal(claimed.status, "claimed");
  assert.throws(() => routes.claimHandoff({
    handoffId: first.id, expectedRevision: first.revision, principalId: "reviewer",
    ownerContextId: "other-context", reviewThreadId: activeThread.id,
  }), /context|conflict|lifecycle/i);
  const released = routes.markHandoffStatus({ handoffId: first.id, expectedRevision: claimed.revision, nextStatus: "awaiting_attachment" });
  assert.equal(released.claimedByPrincipalId, undefined);
  assert.equal(released.claimedByOwnerContextId, undefined);
  assert.throws(() => routes.claimHandoff({
    handoffId: first.id, expectedRevision: released.revision, principalId: "reviewer",
    ownerContextId: "old-context", reviewThreadId: activeThread.id,
  }), /context/i);

  const replacementGrant = threads.createActivation({ routeId: route.id, ownerPrincipalId: "owner", reviewerPrincipalId: "replacement-reviewer" });
  const reboundThread = threads.activate({
    activationSecret: replacementGrant.activationSecret,
    principalId: "replacement-reviewer",
    contextId: "replacement-review-context",
  });
  assert.equal(reboundThread.id, activeThread.id, "reviewer replacement preserves the route's persistent thread identity");
  assert.equal(threads.listMessages(activeThread.id).find((message) => message.handoffId === first.id)?.status, "queued",
    "a previously presented pending packet is requeued for the replacement reviewer context");
  assert.throws(() => routes.claimHandoff({
    handoffId: first.id, expectedRevision: released.revision, principalId: "reviewer",
    ownerContextId: "fresh-review-context", reviewThreadId: activeThread.id,
  }), /principal|context|conflict/i, "the prior reviewer loses claim authority after rebinding");
  const replacementClaim = routes.claimHandoff({
    handoffId: first.id, expectedRevision: released.revision, principalId: "replacement-reviewer",
    ownerContextId: "replacement-review-context", reviewThreadId: reboundThread.id,
  });
  const replacementRelease = routes.markHandoffStatus({
    handoffId: first.id, expectedRevision: replacementClaim.revision, nextStatus: "awaiting_attachment",
  });

  for (const round of [2, 3]) {
    const next = makeHandoff(round);
    assert.equal(threads.getForRoute(route.id, route.routeEpoch)?.id, activeThread.id, "resubmissions reuse the persistent thread");
    const message = threads.listMessages(activeThread.id).find((item) => item.handoffId === next.id)!;
    assert.equal(message.roundNumber, round);
    assert.equal(message.kind, "resubmission");
    assert.equal(message.status, "queued", "reading a thread message does not claim that the host received it");
  }
  const beforeDuplicate = routes.getRouteBySession("session-thread")!.admittedReviewRounds;
  assert.equal(makeHandoff(3).id, threads.listMessages(activeThread.id).find((item) => item.submissionId === "submission-3")?.handoffId, "duplicate submission returns the existing handoff identity");
  assert.equal(routes.getRouteBySession("session-thread")!.admittedReviewRounds, beforeDuplicate, "duplicate submissions do not consume rounds");
  assert.throws(() => makeHandoff(4), /round limit/i);
  assert.equal(routes.getRouteBySession("session-thread")!.completedReviewRounds, 0, "creating review packets does not count completed feedback rounds");

  const paused = routes.setStatus({ workSessionId: "session-thread", status: "paused" });
  threads.setRouteStatus(paused.id, paused.routeEpoch, "paused");
  assert.equal(threads.getForRoute(route.id, route.routeEpoch)?.status, "paused");
  assert.ok(threads.listMessages(activeThread.id).every((item) => item.status !== "queued"), "pausing suppresses queued delivery");
  const resumed = routes.setStatus({ workSessionId: "session-thread", status: "active" });
  threads.setRouteStatus(resumed.id, resumed.routeEpoch, "active");
  assert.equal(threads.getForRoute(route.id, route.routeEpoch)?.id, activeThread.id, "pause and resume preserve the thread binding");

  const changedRoute = routes.configure({
    workSessionId: "session-thread", ownerPrincipalId: "owner", ownerContextId: "owner-context",
    enabled: true, mode: "pinned_conversation", maxReviewRounds: 3, expectedRevision: resumed.revision,
  });
  assert.equal(changedRoute.routeEpoch, route.routeEpoch + 1);
  assert.throws(() => routes.claimHandoff({
    handoffId: first.id, expectedRevision: replacementRelease.revision, principalId: "replacement-reviewer",
    ownerContextId: "replacement-review-context", reviewThreadId: reboundThread.id,
  }), /not claimable|epoch/i);

  // A terminal outcome can never override a committed reviewer verdict, even
  // when the browser attempt itself is orphaned and unrecoverable.
  const fenceRoot = join(root, "terminal-feedback-fence");
  const fenceDb = openDatabase(fenceRoot);
  try {
    fenceDb.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, '/tmp', 'active', 'checkout', 'false', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')").run("ws-fence");
    fenceDb.sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, status, created_at, updated_at) values (?, 'ws-fence', 'owner', 'in_progress', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')").run("session-fence");
    const fenceRoutes = createReviewRouteStore(fenceDb);
    const fenceThreads = createReviewThreadStore(fenceDb);
    const fenceJobs = createReviewerJobStore(fenceDb);
    const fenceRoute = fenceRoutes.configure({
      workSessionId: "session-fence", ownerPrincipalId: "owner", ownerContextId: "owner-context",
      enabled: true, mode: "isolated_review", maxReviewRounds: 2,
      deliveryTransport: "native_cdp", browserProfileId: "profile-fence",
    });
    const fenceHandoff = fenceRoutes.createHandoff({
      routeId: fenceRoute.id, workSessionId: "session-fence", submissionId: "submission-fence",
      reviewEpoch: 1, snapshotKind: "git", snapshotRef: "snapshot-fence", diffSha256: "hash-fence", roundNumber: 1,
    });
    const fencePacketJson = JSON.stringify({ version: 1, packetSha256: "packet-fence", requestedDecision: "review submission-fence" });
    fenceRoutes.setReviewPacket({ handoffId: fenceHandoff.id, payloadJson: fencePacketJson, payloadSha256: createHash("sha256").update(fencePacketJson).digest("hex") });
    const fenceGrant = fenceThreads.createActivation({ routeId: fenceRoute.id, ownerPrincipalId: "owner", reviewerPrincipalId: "reviewer" });
    const fenceThread = fenceThreads.activate({
      activationSecret: fenceGrant.activationSecret, principalId: "reviewer", contextId: "review-context-fence",
      hostKind: "chatgpt", hostConversationId: "operator-fence-chat",
    });
    fenceDb.db.update(reviewThreadsTable).set({
      browserProfileId: "profile-fence", browserGeneration: 7, browserTargetId: "tab-fence",
      browserCdpSessionId: "cdp-fence", conversationUrl: "https://chatgpt.com/c/conversation_fence1",
      conversationKey: "conversation_fence1", conversationFingerprint: "e".repeat(64),
      conversationBindingRevision: 1, conversationBindingStatus: "bound", conversationBindingAssurance: "browser_observed",
    }).where(eq(reviewThreadsTable.id, fenceThread.id)).run();
    const fenceMessage = fenceThreads.listMessages(fenceThread.id).find((item) => item.handoffId === fenceHandoff.id)!;
    const fenceClaim = fenceJobs.claim({ messageId: fenceMessage.id, profileId: "profile-fence", browserGeneration: 7 })!;
    for (const nextStatus of ["browser_ready", "dispatching", "prompt_accepted"] as const) {
      fenceJobs.transition({ attemptId: fenceClaim.attemptId, leaseToken: fenceClaim.leaseToken, profileId: "profile-fence", browserGeneration: 7, nextStatus });
    }
    fenceDb.sqlite.prepare("update review_browser_turns set lease_expires_at = ? where id = ?").run("2000-01-01T00:00:00.000Z", fenceClaim.attemptId);
    const fenceHandoffClaim = fenceRoutes.claimHandoff({
      handoffId: fenceHandoff.id, expectedRevision: fenceHandoff.revision, principalId: "reviewer",
      ownerContextId: "review-context-fence", reviewThreadId: fenceThread.id,
    });
    fenceRoutes.markHandoffStatus({ handoffId: fenceHandoff.id, expectedRevision: fenceHandoffClaim.revision, nextStatus: "feedback_committed" });
    assert.throws(() => fenceJobs.recordTerminalOutcome({
      attemptId: fenceClaim.attemptId, reviewThreadId: fenceThread.id, routeEpoch: fenceRoute.routeEpoch,
      reviewerPrincipalId: "reviewer", classification: "reviewer_unrecoverable", reasonCode: "authentication_unrecoverable",
      inspectionEvidence: "The reviewer channel is lost, but a verdict was already committed.",
    }), /committed|verdict|override/i, "a terminal outcome cannot override a committed reviewer verdict");
    assert.equal(fenceJobs.getTerminalOutcome({ reviewThreadId: fenceThread.id }), undefined,
      "a committed verdict is surfaced as feedback, never as a terminal reviewer failure");
  } finally {
    fenceDb.close();
  }

  // A terminal reviewer outcome survives a database/runtime restart with its
  // evidence, fencing, and verdict-override guarantees intact.
  const terminalRestartRoot = join(root, "terminal-restart");
  const terminalRestartDb = openDatabase(terminalRestartRoot);
  let terminalRestartClosed = false;
  try {
    terminalRestartDb.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, '/tmp', 'active', 'checkout', 'false', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')").run("ws-restart");
    terminalRestartDb.sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, status, created_at, updated_at) values (?, 'ws-restart', 'owner', 'in_progress', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')").run("session-restart");
    const restartRoutes = createReviewRouteStore(terminalRestartDb);
    const restartThreads = createReviewThreadStore(terminalRestartDb);
    const restartJobs = createReviewerJobStore(terminalRestartDb);
    const restartRoute = restartRoutes.configure({
      workSessionId: "session-restart", ownerPrincipalId: "owner", ownerContextId: "owner-context",
      enabled: true, mode: "pinned_conversation", maxReviewRounds: 2,
      deliveryTransport: "native_cdp", browserProfileId: "profile-restart",
    });
    const restartHandoff = restartRoutes.createHandoff({
      routeId: restartRoute.id, workSessionId: "session-restart", submissionId: "submission-restart",
      reviewEpoch: 1, snapshotKind: "git", snapshotRef: "snapshot-restart", diffSha256: "hash-restart", roundNumber: 1,
    });
    const restartPacketJson = JSON.stringify({ version: 1, packetSha256: "packet-restart", requestedDecision: "review submission-restart" });
    restartRoutes.setReviewPacket({ handoffId: restartHandoff.id, payloadJson: restartPacketJson, payloadSha256: createHash("sha256").update(restartPacketJson).digest("hex") });
    const restartGrant = restartThreads.createActivation({ routeId: restartRoute.id, ownerPrincipalId: "owner", reviewerPrincipalId: "reviewer" });
    const restartThread = restartThreads.activate({
      activationSecret: restartGrant.activationSecret, principalId: "reviewer", contextId: "review-context-restart",
      hostKind: "chatgpt", hostConversationId: "operator-restart-chat",
    });
    terminalRestartDb.db.update(reviewThreadsTable).set({
      browserProfileId: "profile-restart", browserGeneration: 7, browserTargetId: "tab-restart",
      browserCdpSessionId: "cdp-restart", conversationUrl: "https://chatgpt.com/c/conversation_restart1",
      conversationKey: "conversation_restart1", conversationFingerprint: "d".repeat(64),
      conversationBindingRevision: 1, conversationBindingStatus: "bound", conversationBindingAssurance: "browser_observed",
    }).where(eq(reviewThreadsTable.id, restartThread.id)).run();
    const restartMessage = restartThreads.listMessages(restartThread.id).find((item) => item.handoffId === restartHandoff.id)!;
    const restartClaim = restartJobs.claim({ messageId: restartMessage.id, profileId: "profile-restart", browserGeneration: 7 })!;
    for (const nextStatus of ["browser_ready", "dispatching", "prompt_accepted", "model_generating"] as const) {
      restartJobs.transition({ attemptId: restartClaim.attemptId, leaseToken: restartClaim.leaseToken, profileId: "profile-restart", browserGeneration: 7, nextStatus });
    }
    const restartPartialText = "unrecoverable draft";
    restartJobs.recordPartialObservation({
      attemptId: restartClaim.attemptId, leaseToken: restartClaim.leaseToken,
      profileId: "profile-restart", browserGeneration: 7,
      textPrefix: restartPartialText, textSha256: createHash("sha256").update(restartPartialText).digest("hex"),
      provenance: "chatgpt-dom",
    });
    terminalRestartDb.sqlite.prepare("update review_browser_turns set lease_expires_at = ? where id = ?").run("2000-01-01T00:00:00.000Z", restartClaim.attemptId);
    const recordedRestart = restartJobs.recordTerminalOutcome({
      attemptId: restartClaim.attemptId, reviewThreadId: restartThread.id, routeEpoch: restartRoute.routeEpoch,
      reviewerPrincipalId: "reviewer", classification: "reviewer_unrecoverable", reasonCode: "conversation_lost",
      inspectionEvidence: "The bound conversation is gone and the reviewer channel cannot be re-established.",
    });
    terminalRestartDb.close();
    terminalRestartClosed = true;
    const reopenedDb = openDatabase(terminalRestartRoot);
    try {
      const reopenedJobs = createReviewerJobStore(reopenedDb);
      const reopenedOutcome = reopenedJobs.getTerminalOutcome({ reviewThreadId: restartThread.id })!;
      assert.equal(reopenedOutcome.attemptId, restartClaim.attemptId);
      assert.equal(reopenedOutcome.classification, "reviewer_unrecoverable");
      assert.equal(reopenedOutcome.reasonCode, "conversation_lost");
      assert.equal(reopenedOutcome.evidenceSha256, recordedRestart.evidenceSha256);
      assert.equal(reopenedOutcome.partialPrefix, restartPartialText, "preserved partial evidence survives restart");
      assert.equal(reopenedOutcome.partialComplete, false);
      assert.equal(reopenedJobs.getActiveForThread(restartThread.id), undefined,
        "no active browser turn resurrects across restart");
      assert.throws(() => reopenedJobs.recordTerminalOutcome({
        attemptId: restartClaim.attemptId, reviewThreadId: restartThread.id, routeEpoch: restartRoute.routeEpoch,
        reviewerPrincipalId: "reviewer", classification: "reviewer_unrecoverable", reasonCode: "conversation_lost",
        inspectionEvidence: "A second declaration after restart must still be rejected.",
      }), /terminal|failed|reconciled|unavailable/i, "terminal fencing survives restart");
      assert.throws(() => reopenedJobs.resolveUncertainAttemptForRetry({
        attemptId: restartClaim.attemptId, reviewThreadId: restartThread.id, routeEpoch: restartRoute.routeEpoch,
        reviewerPrincipalId: "reviewer", confirmPromptAbsent: true,
        inspectionEvidence: "Recovery after restart must not resurrect a terminal attempt.",
      }), /unavailable|reconciled|terminal|failed/i, "the recovery path stays fenced after restart");
    } finally {
      reopenedDb.close();
    }
  } finally {
    if (!terminalRestartClosed) terminalRestartDb.close();
  }

  // Pending thread state is durable across a database/runtime restart.
  const recoveryRoot = join(root, "restart-recovery");
  const recoveryDb = openDatabase(recoveryRoot);
  recoveryDb.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, '/tmp', 'active', 'checkout', 'false', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')").run("ws-recovery");
  recoveryDb.sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, status, created_at, updated_at) values (?, 'ws-recovery', 'owner', 'in_progress', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')").run("session-recovery");
  const recoveryRoutes = createReviewRouteStore(recoveryDb);
  const recoveryThreads = createReviewThreadStore(recoveryDb);
  const recoveryRoute = recoveryRoutes.configure({
    workSessionId: "session-recovery", ownerPrincipalId: "owner", ownerContextId: "owner-context",
    enabled: true, mode: "isolated_review", maxReviewRounds: 2,
  });
  const recoveryHandoff = recoveryRoutes.createHandoff({
    routeId: recoveryRoute.id, workSessionId: "session-recovery", submissionId: "submission-recovery",
    reviewEpoch: 1, snapshotKind: "git", snapshotRef: "snapshot-recovery", diffSha256: "hash-recovery", roundNumber: 1,
  });
  const recoveryGrant = recoveryThreads.createActivation({ routeId: recoveryRoute.id, ownerPrincipalId: "owner", reviewerPrincipalId: "reviewer" });
  const recoveryThread = recoveryThreads.activate({ activationSecret: recoveryGrant.activationSecret, principalId: "reviewer", contextId: "review-context-recovery" });
  const recoveryClaim = recoveryRoutes.claimHandoff({
    handoffId: recoveryHandoff.id,
    expectedRevision: recoveryHandoff.revision,
    principalId: "reviewer",
    ownerContextId: "review-context-recovery",
    reviewThreadId: recoveryThread.id,
    claimLeaseMs: 1_000,
  });
  recoveryDb.close();
  await new Promise((resolve) => setTimeout(resolve, 1_050));
  const restartedDb = openDatabase(recoveryRoot);
  const restartedRoutes = createReviewRouteStore(restartedDb);
  const restartedThreads = createReviewThreadStore(restartedDb);
  assert.equal(restartedThreads.getForRoute(recoveryRoute.id, recoveryRoute.routeEpoch)?.id, recoveryThread.id);
  assert.equal(restartedThreads.listMessages(recoveryThread.id).find((item) => item.handoffId === recoveryHandoff.id)?.status, "reviewer_claimed",
    "a crash after claim preserves the exact in-flight review packet");
  const recoveredClaim = restartedRoutes.claimHandoff({
    handoffId: recoveryHandoff.id,
    expectedRevision: recoveryClaim.revision,
    principalId: "reviewer",
    ownerContextId: "review-context-recovery",
    reviewThreadId: recoveryThread.id,
    claimLeaseMs: 10_000,
  });
  assert.equal(recoveredClaim.status, "claimed", "a restarted reviewer can recover the expired durable claim");
  assert.ok(Date.parse(recoveredClaim.claimExpiresAt!) > Date.now(), "restart recovery grants a new bounded claim lease");
  restartedDb.close();
  db.close();
} finally {
  await rm(root, { recursive: true, force: true });
}
console.log("review-thread.test.ts: all assertions passed");
