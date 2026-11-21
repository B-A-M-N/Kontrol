/**
 * Backend regression for the reviewer action projection. Uses real work-session
 * records: a submission's authoritative status is `pending | reviewed`, so a
 * projection that checks invented vocabularies (`pending_review` / `submitted`)
 * must fail here. The projection must also disappear once feedback is recorded.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { createEventStore } from "../event-log.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { registerSessionTools } from "./session-tools.js";

function fakeServer() {
  const handlers = new Map<string, (a: any) => any>();
  return {
    registerTool: (name: string, _cfg: unknown, handler: (a: any) => any) => { handlers.set(name, handler); return undefined; },
    handlers,
  };
}

const root = mkdtempSync(join(tmpdir(), "kontrol-reviewer-actions-"));
const database = openDatabase(root);
const workspaceStore = new SqliteWorkspaceStore(database);
const workspace = workspaceStore.createSession({ id: "ws-reviewer-actions", root: "/tmp" });
const workSessions = createWorkSessionManager(database);
const eventStore = createEventStore(database);

const server = fakeServer();
registerSessionTools(server as any, {
  db: database,
  workspaces: {} as any,
  workSessions,
  reviewCheckpoints: {} as any,
  agentRegistry: { getRunByWorkSessionId: () => undefined } as any,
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
  rmSync(root, { recursive: true, force: true });
}
console.log("session-tools.reviewer-actions.test.ts: all assertions passed");
