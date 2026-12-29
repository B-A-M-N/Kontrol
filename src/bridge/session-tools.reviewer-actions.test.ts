/**
 * Backend regression for the reviewer action projection. Uses real work-session
 * records: a submission's authoritative status is `pending | reviewed`, so a
 * projection that checks invented vocabularies (`pending_review` / `submitted`)
 * must fail here. The projection must also disappear once feedback is recorded.
 */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { createEventStore } from "../event-log.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { registerSessionTools } from "./session-tools.js";
import { canonicalizeExecutionIdentity } from "../review-thread/worker-execution-identity.js";

function fakeServer() {
  const handlers = new Map<string, (a: any) => any>();
  return {
    registerTool: (name: string, _cfg: unknown, handler: (a: any) => any) => { handlers.set(name, handler); return undefined; },
    handlers,
  };
}

const rawRoot = mkdtempSync(join(tmpdir(), "kontrol-reviewer-actions-"));
const root = typeof realpathSync.native === "function" ? realpathSync.native(rawRoot) : realpathSync(rawRoot);
const database = openDatabase(root);
const workspaceStore = new SqliteWorkspaceStore(database);
const workspace = workspaceStore.createSession({ id: "ws-reviewer-actions", root });
const workSessions = createWorkSessionManager(database);
const eventStore = createEventStore(database);

const server = fakeServer();
registerSessionTools(server as any, {
  db: database,
  workspaces: {} as any,
  workSessions,
  reviewCheckpoints: {} as any,
  agentRegistry: {
    getRunByWorkSessionId: () => ({
      runId: "run-reviewer-actions",
      agentId: "agent-hermes",
      agentName: "hermes-agent",
      attemptNumber: 2,
      remoteRunId: "native-42",
      status: "running",
      webhookDelivered: false,
      createdAt: new Date().toISOString(),
    }),
    getLatestDispatchAttemptForRun: () => {
      const pinned = canonicalizeExecutionIdentity({
        agentId: "agent-hermes",
        adapter: "hermes-native",
        provider: "nvidia",
        model: "nvidia/nemotron-3-ultra-550b-a55b",
        providerConfigSha256: "cfg-sha",
      })!;
      return {
        dispatchIdempotencyKey: "disp-reviewer-actions-2",
        runId: "run-1",
        agentId: "agent-hermes",
        attemptNumber: 2,
        remoteRunId: "native-42",
        status: "accepted",
        executionIdentityJson: pinned.identityJson,
        executionIdentitySha256: pinned.identitySha256,
        executionIdentitySource: "peer_acceptance" as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    },
    getAgentAdapterMetadata: () => ({
      adapter: "hermes-native",
      provider: "other-provider-must-not-override-pinned-attempt",
      model: "other/model",
      providerConfigSha256: "other-sha",
    }),
  } as any,
  eventStore,
  continuationManager: {} as any,
  reviewWorkflow: {} as any,
  knownAgents: [],
  principalRole: "reviewer",
  principalId: "reviewer-1",
} as any);

const snapshot = (sessionId: string) =>
  server.handlers.get("get_work_session_snapshot")!({ sessionId }) as Promise<{
    isError?: boolean;
    structuredContent: Record<string, any>;
  }>;

const session = workSessions.create({
  workspaceSessionId: workspace.id,
  submittedBy: "worker",
  title: "reviewer action projection regression",
});

try {
  const before = await snapshot(session.id);
  assert.notEqual(before.isError, true, JSON.stringify(before));
  assert.equal(before.structuredContent.status, "in_progress");
  assert.equal(before.structuredContent.execution.agentId, "agent-hermes");
  assert.equal(before.structuredContent.execution.agentName, "hermes-agent");
  assert.equal(before.structuredContent.execution.attemptNumber, 2);
  assert.equal(before.structuredContent.execution.remoteRunId, "native-42");
  assert.equal(before.structuredContent.execution.adapter, "hermes-native");
  assert.equal(before.structuredContent.execution.provider, "nvidia");
  assert.equal(before.structuredContent.execution.model, "nvidia/nemotron-3-ultra-550b-a55b");
  assert.equal(before.structuredContent.execution.providerConfigSha256, "cfg-sha");
  assert.equal(before.structuredContent.execution.identitySource, "dispatch_attempt");
  assert.equal(before.structuredContent.execution.executionIdentitySource, "peer_acceptance");
  assert.equal(before.structuredContent.execution.executionState, "running");
  assert.equal(before.structuredContent.reviewerActions.approve.enabled, false, "no submission yet");

  const submission = workSessions.submitForReview({
    workSessionId: session.id,
    diff: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n",
    message: "ready for review",
  });
  assert.equal(submission.status, "pending", "the real store creates a pending submission");
  const current = workSessions.get(session.id);
  assert.equal(current?.status, "awaiting_review");
  assert.equal(workSessions.getLatestSubmission(session.id)?.status, "pending");

  const pending = await snapshot(session.id);
  assert.notEqual(pending.isError, true, JSON.stringify(pending));
  assert.equal(pending.structuredContent.status, "awaiting_review");
  assert.equal(pending.structuredContent.latestSubmission.status, "pending");
  assert.equal(pending.structuredContent.reviewerActions.approve.enabled, true, "approve must be available for a pending submission");
  assert.equal(pending.structuredContent.reviewerActions.requestChanges.enabled, true, "requestChanges must be available for a pending submission");
  assert.equal(pending.structuredContent.reviewerActions.reject.enabled, true, "reject must be available for a pending submission");
  assert.equal(pending.structuredContent.reviewerActions.cancel.enabled, true);
  assert.equal(pending.structuredContent.reviewerActions.handoff.enabled, false, "handoff is blocked while awaiting review");

  workSessions.submitFeedback({
    workSessionId: session.id,
    submissionId: submission.id,
    verdict: "approve",
    reviewerId: "reviewer-1",
  });
  const reviewed = await snapshot(session.id);
  assert.equal(reviewed.structuredContent.latestSubmission.status, "reviewed");
  assert.equal(reviewed.structuredContent.reviewerActions.approve.enabled, false, "decision actions close after feedback");
  assert.equal(reviewed.structuredContent.reviewerActions.requestChanges.enabled, false);
  assert.equal(reviewed.structuredContent.reviewerActions.reject.enabled, false);

  // The pure evaluator is shared with the projection: no pending submission
  // means no decision actions, regardless of any stale string vocabulary.
  const { evaluateReviewerDecisionAvailability, hasPendingReviewSubmission } = await import("./session-tools.js");
  const currentAfter = workSessions.get(session.id)!;
  assert.equal(hasPendingReviewSubmission(currentAfter), false, "the reviewed session is no longer pending review");
  const availability = evaluateReviewerDecisionAvailability({
    session: currentAfter,
    submission: workSessions.getLatestSubmission(session.id),
    reviewerOwnerContextId: "reviewer-1",
  });
  assert.equal(availability.enabled, false);
  assert.match(availability.reason ?? "", /No pending submission/);
} finally {
  workspaceStore.close();
  database.close();
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    if (process.platform !== "win32") throw err;
  }
}
console.log("session-tools.reviewer-actions.test.ts: all assertions passed");
