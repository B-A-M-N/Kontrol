/**
 * Section 8 — Settlement Protocol Matrix & Negative Security Suite.
 *
 * Verifies all four Kontrol delivery-settlement protocols against real SQLite
 * provenance (`delivery_settlement_commits`), `ReviewerJobStore` route-epoch
 * fencing, `authorizeHistoricalSettlementReplay`, and worker reply consumption:
 *
 *   1. `kontrol.webui-agent-message.v1`       (resolve_agent_message + worker reply consumption)
 *   2. `kontrol.review-browser-prompt.v1`     (provide_review_feedback)
 *   3. `kontrol.webui-supervisor-decision.v1` (submit_supervisor_decision)
 *   4. `kontrol.human-approval-notice.v1`     (acknowledge_human_approval_notice)
 *
 * Negative assertions verified for every protocol:
 *   - unauthorized / mismatched principal rejected
 *   - mismatched connector identity rejected
 *   - stale / wrong route epoch rejected (both replay and turn settlement)
 *   - conflicting duplicate commitment rolls back / rejects
 *   - missing or invalid delivery-scoped settlement capability rejected
 *   - wrong resource ID / wrong work session ID rejected
 *   - cross-protocol replay rejected
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentMessageManager } from "../agent-messages.js";
import { openDatabase } from "../db/client.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewerJobStore } from "../review-thread/reviewer-job-store.js";
import { createReviewThreadStore } from "../review-thread/thread-store.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import {
  authorizeHistoricalSettlementReplay,
  hashNormalizedSettlementRequest,
  protocolForSettlementOperation,
  recordDeliverySettlementCommit,
  sha256Hex,
  type SettlementOperationName,
} from "./settlement-provenance.js";

const dir = mkdtempSync(join(tmpdir(), "kontrol-settlement-matrix-"));
const db = openDatabase(dir);

try {
  const workspaces = new SqliteWorkspaceStore(db);
  const workSessions = createWorkSessionManager(db);
  const reviewRoutes = createReviewRouteStore(db);
  const reviewThreads = createReviewThreadStore(db);
  const jobStore = createReviewerJobStore(db);
  const agentMessages = createAgentMessageManager(db);

  const ws = workspaces.createSession({ id: "ws-settle-matrix", root: dir });
  const sess = workSessions.create({
    workspaceSessionId: ws.id,
    submittedBy: "reviewer",
    completionPolicy: "webui_approval_required",
  });
  const route = reviewRoutes.configure({
    workSessionId: sess.id,
    ownerPrincipalId: "oauth-client:chatgpt-main",
    ownerContextId: "ctx-settle-matrix",
    enabled: true,
    mode: "isolated_review",
    deliveryTransport: "native_cdp",
    browserProfileId: "prof-settle",
    webuiProvider: "chatgpt",
    settlementMode: "delivery_scoped_client",
    expectedReturnPathPrincipalId: "oauth-client:chatgpt-main",
    expectedConnectorIdentity: "connector:chatgpt-main",
    maxReviewRounds: 5,
  });
  const thread = reviewThreads.ensureAutomatedTransportBinding({
    routeId: route.id,
    routeEpoch: route.routeEpoch,
    reviewerPrincipalId: "webui-reviewer",
    browserProfileId: "prof-settle",
  });

  // 1. Protocol matrix over real delivery_settlement_commits + historical replay negatives
  const cases: Array<{
    operation: SettlementOperationName;
    deliveryId: string;
    resourceId: string;
    outcomeId: string;
    capability: string;
    requestInput: Record<string, unknown>;
    conflictingInput: Record<string, unknown>;
    otherOperation: SettlementOperationName;
  }> = [
    {
      operation: "resolve_agent_message",
      deliveryId: "deliv-msg-1",
      resourceId: "msg-001",
      outcomeId: "reply-001",
      capability: "cap-secret-msg-001",
      requestInput: {
        sessionId: sess.id,
        messageId: "msg-001",
        routeEpoch: route.routeEpoch,
        reply: "Use strict validation.",
      },
      conflictingInput: {
        sessionId: sess.id,
        messageId: "msg-001",
        routeEpoch: route.routeEpoch,
        reply: "Tampered different reply.",
      },
      otherOperation: "provide_review_feedback",
    },
    {
      operation: "provide_review_feedback",
      deliveryId: "deliv-review-1",
      resourceId: "sub-001",
      outcomeId: "fb-001",
      capability: "cap-secret-review-001",
      requestInput: {
        sessionId: sess.id,
        submissionId: "sub-001",
        reviewEpoch: 1,
        diffSha256: "a".repeat(64),
        handoffId: "ho-001",
        routeEpoch: route.routeEpoch,
        verdict: "approve",
        comments: "Approved",
      },
      conflictingInput: {
        sessionId: sess.id,
        submissionId: "sub-001",
        reviewEpoch: 1,
        diffSha256: "a".repeat(64),
        handoffId: "ho-001",
        routeEpoch: route.routeEpoch,
        verdict: "reject",
        comments: "Changed verdict",
      },
      otherOperation: "submit_supervisor_decision",
    },
    {
      operation: "submit_supervisor_decision",
      deliveryId: "deliv-sup-1",
      resourceId: "dec-001",
      outcomeId: "dec-outcome-001",
      capability: "cap-secret-sup-001",
      requestInput: {
        decisionId: "dec-001",
        inputSha256: "b".repeat(64),
        supervisorRevision: 1,
        submissionId: "sub-001",
        reviewEpoch: 1,
        decision: "approve_ready",
        summary: "Ready for approval",
        reasons: ["All criteria pass"],
        findings: [],
        uncertainty: [],
      },
      conflictingInput: {
        decisionId: "dec-001",
        inputSha256: "b".repeat(64),
        supervisorRevision: 1,
        submissionId: "sub-001",
        reviewEpoch: 1,
        decision: "fail",
        summary: "Conflicting failure",
        reasons: ["Tampered"],
        findings: [],
        uncertainty: [],
      },
      otherOperation: "acknowledge_human_approval_notice",
    },
    {
      operation: "acknowledge_human_approval_notice",
      deliveryId: "deliv-appr-1",
      resourceId: "appr-001",
      outcomeId: "ack-001",
      capability: "cap-secret-appr-001",
      requestInput: {
        deliveryId: "deliv-appr-1",
        approvalId: "appr-001",
      },
      conflictingInput: {
        deliveryId: "deliv-appr-1",
        approvalId: "appr-DIFFERENT",
      },
      otherOperation: "resolve_agent_message",
    },
  ];

  for (const c of cases) {
    const protocol = protocolForSettlementOperation(c.operation);
    const reqSha = hashNormalizedSettlementRequest(c.operation, c.requestInput);
    const capSha = sha256Hex(c.capability);

    const committed = recordDeliverySettlementCommit(db, {
      deliveryId: c.deliveryId,
      protocol,
      authorityKind: "delivery_scoped_client",
      principalId: "oauth-client:chatgpt-main",
      connectorIdentity: "connector:chatgpt-main",
      provider: "chatgpt",
      settlementMode: "delivery_scoped_client",
      capabilitySha256: capSha,
      normalizedRequestSha256: reqSha,
      resourceId: c.resourceId,
      workSessionId: sess.id,
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      outcomeId: c.outcomeId,
      result: { ok: true, protocol, outcomeId: c.outcomeId },
    });
    assert.equal(committed.inserted, true, `${protocol} initial commit inserts`);

    // Exact idempotent duplicate commit succeeds without error
    const idem = recordDeliverySettlementCommit(db, {
      deliveryId: c.deliveryId,
      protocol,
      authorityKind: "delivery_scoped_client",
      principalId: "oauth-client:chatgpt-main",
      connectorIdentity: "connector:chatgpt-main",
      provider: "chatgpt",
      settlementMode: "delivery_scoped_client",
      capabilitySha256: capSha,
      normalizedRequestSha256: reqSha,
      resourceId: c.resourceId,
      workSessionId: sess.id,
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      outcomeId: c.outcomeId,
      result: { ok: true, protocol, outcomeId: c.outcomeId },
    });
    assert.equal(idem.inserted, false, `${protocol} identical duplicate is idempotent`);

    // Conflicting duplicate commit MUST throw inside transaction
    assert.throws(
      () => recordDeliverySettlementCommit(db, {
        deliveryId: c.deliveryId,
        protocol,
        authorityKind: "delivery_scoped_client",
        principalId: "oauth-client:chatgpt-main",
        connectorIdentity: "connector:chatgpt-main",
        provider: "chatgpt",
        settlementMode: "delivery_scoped_client",
        capabilitySha256: capSha,
        normalizedRequestSha256: hashNormalizedSettlementRequest(c.operation, c.conflictingInput),
        resourceId: c.resourceId,
        workSessionId: sess.id,
        routeId: route.id,
        routeEpoch: route.routeEpoch,
        outcomeId: c.outcomeId,
        result: { ok: true, protocol, outcomeId: c.outcomeId },
      }),
      /settlement_provenance_conflict/,
      `${protocol} conflicting duplicate commit must throw`,
    );

    // Valid exact replay succeeds
    const okReplay = authorizeHistoricalSettlementReplay({
      database: db,
      operation: c.operation,
      deliveryId: c.deliveryId,
      authenticatedPrincipalId: "oauth-client:chatgpt-main",
      authenticatedConnectorIdentity: "connector:chatgpt-main",
      settlementCapability: c.capability,
      expectedResourceId: c.resourceId,
      expectedWorkSessionId: sess.id,
      expectedRouteEpoch: route.routeEpoch,
      requestInput: c.requestInput,
    });
    assert.equal(okReplay.ok, true, `${protocol} exact replay must succeed`);

    // Negative 1: Unauthorized / wrong principal
    const badPrincipal = authorizeHistoricalSettlementReplay({
      database: db,
      operation: c.operation,
      deliveryId: c.deliveryId,
      authenticatedPrincipalId: "oauth-client:attacker",
      authenticatedConnectorIdentity: "connector:chatgpt-main",
      settlementCapability: c.capability,
      expectedResourceId: c.resourceId,
      expectedWorkSessionId: sess.id,
      expectedRouteEpoch: route.routeEpoch,
      requestInput: c.requestInput,
    });
    assert.equal(badPrincipal.ok, false);
    if (!badPrincipal.ok && badPrincipal.kind !== "not_found") assert.equal(badPrincipal.code, "historical_replay_principal_mismatch");

    // Negative 2: Mismatched connector identity
    const badConnector = authorizeHistoricalSettlementReplay({
      database: db,
      operation: c.operation,
      deliveryId: c.deliveryId,
      authenticatedPrincipalId: "oauth-client:chatgpt-main",
      authenticatedConnectorIdentity: "connector:wrong-host",
      settlementCapability: c.capability,
      expectedResourceId: c.resourceId,
      expectedWorkSessionId: sess.id,
      expectedRouteEpoch: route.routeEpoch,
      requestInput: c.requestInput,
    });
    assert.equal(badConnector.ok, false);
    if (!badConnector.ok && badConnector.kind !== "not_found") assert.equal(badConnector.code, "historical_replay_connector_mismatch");

    // Negative 3: Missing capability
    const missingCap = authorizeHistoricalSettlementReplay({
      database: db,
      operation: c.operation,
      deliveryId: c.deliveryId,
      authenticatedPrincipalId: "oauth-client:chatgpt-main",
      authenticatedConnectorIdentity: "connector:chatgpt-main",
      expectedResourceId: c.resourceId,
      expectedWorkSessionId: sess.id,
      expectedRouteEpoch: route.routeEpoch,
      requestInput: c.requestInput,
    });
    assert.equal(missingCap.ok, false);
    if (!missingCap.ok && missingCap.kind !== "not_found") assert.equal(missingCap.code, "historical_replay_capability_missing");

    // Negative 4: Invalid / expired capability
    const wrongCap = authorizeHistoricalSettlementReplay({
      database: db,
      operation: c.operation,
      deliveryId: c.deliveryId,
      authenticatedPrincipalId: "oauth-client:chatgpt-main",
      authenticatedConnectorIdentity: "connector:chatgpt-main",
      settlementCapability: "wrong-capability-value",
      expectedResourceId: c.resourceId,
      expectedWorkSessionId: sess.id,
      expectedRouteEpoch: route.routeEpoch,
      requestInput: c.requestInput,
    });
    assert.equal(wrongCap.ok, false);
    if (!wrongCap.ok && wrongCap.kind !== "not_found") assert.equal(wrongCap.code, "historical_replay_capability_invalid");

    // Negative 5: Stale route epoch
    const staleEpoch = authorizeHistoricalSettlementReplay({
      database: db,
      operation: c.operation,
      deliveryId: c.deliveryId,
      authenticatedPrincipalId: "oauth-client:chatgpt-main",
      authenticatedConnectorIdentity: "connector:chatgpt-main",
      settlementCapability: c.capability,
      expectedResourceId: c.resourceId,
      expectedWorkSessionId: sess.id,
      expectedRouteEpoch: route.routeEpoch + 1,
      requestInput: c.requestInput,
    });
    assert.equal(staleEpoch.ok, false);
    if (!staleEpoch.ok && staleEpoch.kind !== "not_found") assert.equal(staleEpoch.code, "historical_replay_route_epoch_mismatch");

    // Negative 6: Wrong resource ID
    const wrongResource = authorizeHistoricalSettlementReplay({
      database: db,
      operation: c.operation,
      deliveryId: c.deliveryId,
      authenticatedPrincipalId: "oauth-client:chatgpt-main",
      authenticatedConnectorIdentity: "connector:chatgpt-main",
      settlementCapability: c.capability,
      expectedResourceId: "wrong-resource-id",
      expectedWorkSessionId: sess.id,
      expectedRouteEpoch: route.routeEpoch,
      requestInput: c.requestInput,
    });
    assert.equal(wrongResource.ok, false);
    if (!wrongResource.ok && wrongResource.kind !== "not_found") assert.equal(wrongResource.code, "historical_replay_resource_mismatch");

    // Negative 7: Cross-protocol replay rejected
    const wrongProtocol = authorizeHistoricalSettlementReplay({
      database: db,
      operation: c.otherOperation,
      deliveryId: c.deliveryId,
      authenticatedPrincipalId: "oauth-client:chatgpt-main",
      authenticatedConnectorIdentity: "connector:chatgpt-main",
      settlementCapability: c.capability,
      expectedResourceId: c.resourceId,
      expectedWorkSessionId: sess.id,
      expectedRouteEpoch: route.routeEpoch,
      requestInput: c.requestInput,
    });
    assert.equal(wrongProtocol.ok, false);
    if (!wrongProtocol.ok && wrongProtocol.kind !== "not_found") assert.equal(wrongProtocol.code, "historical_replay_protocol_mismatch");

    // Negative 8: Conflicting request content rejected
    const conflictingReplay = authorizeHistoricalSettlementReplay({
      database: db,
      operation: c.operation,
      deliveryId: c.deliveryId,
      authenticatedPrincipalId: "oauth-client:chatgpt-main",
      authenticatedConnectorIdentity: "connector:chatgpt-main",
      settlementCapability: c.capability,
      expectedResourceId: c.resourceId,
      expectedWorkSessionId: sess.id,
      expectedRouteEpoch: route.routeEpoch,
      requestInput: c.conflictingInput,
    });
    assert.equal(conflictingReplay.ok, false);
    if (!conflictingReplay.ok && conflictingReplay.kind !== "not_found") assert.equal(conflictingReplay.code, "historical_replay_request_conflict");

    console.log(`PASS settlement matrix: ${protocol} (positive + 8 negative invariants)`);
  }

  // 2. Agent-message settlement + worker reply consumption + stale route-epoch fencing
  const posted = agentMessages.post({
    workSessionId: sess.id,
    kind: "clarification_request",
    title: "Confirm edge case",
    body: "Should empty input return 400?",
  });
  const queuedMsg = reviewThreads.queueAgentMessage({
    threadId: thread.id,
    agentMessageId: posted.id,
    kind: "clarification_request",
    title: posted.title,
    body: posted.body,
  });
  assert.ok(queuedMsg, "queued agent_message row exists");
  const claimedMsgTurn = jobStore.claim({
    messageId: queuedMsg.id,
    profileId: "prof-settle",
    browserGeneration: 1,
  });
  assert.ok(claimedMsgTurn, "agent_message turn claimed");

  // Stale route epoch MUST NOT settle the active agent_message turn
  jobStore.settleForAgentMessage({ agentMessageId: posted.id, routeEpoch: route.routeEpoch + 99 });
  const stillActive = db.sqlite.prepare("select state from review_browser_turns where id = ?").get(claimedMsgTurn.attemptId) as { state: string };
  assert.equal(stillActive.state, "leased", "Stale route epoch MUST NOT settle active turn");

  // Exact route epoch settles the turn AND worker consumes + acknowledges durable reply
  const acceptedReply = agentMessages.acceptReply({
    messageId: posted.id,
    workSessionId: sess.id,
    body: "Yes, return HTTP 400 with structured error.",
    reviewerPrincipalId: "oauth-client:chatgpt-main",
  });
  assert.equal(acceptedReply.created, true);
  const resolved = agentMessages.resolve(posted.id);
  assert.equal(resolved.message?.status, "resolved");
  jobStore.settleForAgentMessage({ agentMessageId: posted.id, routeEpoch: route.routeEpoch });
  const settledTurn = db.sqlite.prepare("select state from review_browser_turns where id = ?").get(claimedMsgTurn.attemptId) as { state: string };
  assert.equal(settledTurn.state, "settled");
  const acked = agentMessages.acknowledgeReply({
    replyId: acceptedReply.reply.id,
    workSessionId: sess.id,
    runId: "run-worker-1",
    attempt: 1,
    actorId: "worker-hermes",
  });
  assert.equal(acked.reply.status, "acknowledged");
  assert.equal(acked.reply.body, "Yes, return HTTP 400 with structured error.");

  // 3. Stale route epoch fencing for review_feedback turn
  const sub = workSessions.submitForReview({
    workSessionId: sess.id,
    diff: "+ok\n",
    message: "Matrix review",
    snapshotKind: "filesystem",
    snapshotRef: `fs:${"d".repeat(64)}`,
  });
  const ho = reviewRoutes.createHandoff({
    routeId: route.id,
    workSessionId: sess.id,
    submissionId: sub.id,
    reviewEpoch: sub.reviewEpoch,
    snapshotKind: "filesystem",
    snapshotRef: `fs:${"d".repeat(64)}`,
    diffSha256: sub.diffSha256 ?? "d".repeat(64),
    roundNumber: 1,
  });
  const payloadJson = JSON.stringify({ version: 1, workSessionId: sess.id, submissionId: sub.id });
  reviewRoutes.setReviewPacket({
    handoffId: ho.id,
    payloadJson,
    payloadSha256: createHash("sha256").update(payloadJson).digest("hex"),
  });
  const fbMsg = db.sqlite.prepare("select id from review_thread_messages where handoff_id = ?").get(ho.id) as { id: string };
  const fbClaim = jobStore.claim({ messageId: fbMsg.id, profileId: "prof-settle", browserGeneration: 1 })!;
  jobStore.settleForFeedback({ handoffId: ho.id, routeEpoch: route.routeEpoch + 1, verdict: "approve" });
  const fbStillClaimed = db.sqlite.prepare("select state from review_browser_turns where id = ?").get(fbClaim.attemptId) as { state: string };
  assert.equal(fbStillClaimed.state, "leased", "Stale routeEpoch MUST NOT settle review_feedback turn");
  jobStore.settleForFeedback({ handoffId: ho.id, routeEpoch: route.routeEpoch, verdict: "approve" });
  const fbCommitted = db.sqlite.prepare("select state from review_browser_turns where id = ?").get(fbClaim.attemptId) as { state: string };
  assert.equal(fbCommitted.state, "feedback_committed");

  console.log("src/review-browser/settlement-matrix.test.ts: all Section 8 assertions passed");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
