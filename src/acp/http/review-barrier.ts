/**
 * Review barrier: the completion rule for finished worker turns.
 *
 * Extracted verbatim from acp-server.ts's createAcpServer closure (P1
 * decomposition). A zero exit code is NOT approval — the work session's
 * durable state decides what the exit means. Shared by run-routes
 * (cancellation/resume) and event-routes (adapter lifecycle events).
 */
import { createHash } from "node:crypto";
import type { AcpContext } from "./context.js";
import { requiresReviewerApproval, TERMINAL_WORK_SESSION_STATUSES, validWorkSessionPolicy } from "../../work-sessions/types.js";

export function makeReviewBarrier(ctx: AcpContext) {
  const { workspaces, workSessions, agentRegistry, eventStore, reviewCheckpoints, reviewWorkflow } = ctx;

  // Session statuses after which a fresh `failed`/`completed` event must not
  // overwrite the logical outcome (the reviewer's verdict is authoritative).
  const TERMINAL_SESSION_STATUSES = TERMINAL_WORK_SESSION_STATUSES;

  const cancellationFenced = (runId: string, sessionId: string) => {
    const session = workSessions.get(sessionId);
    const run = agentRegistry.getRun(runId);
    return !session || session.status === "cancelling" || session.status === "cancelled" || run?.status === "cancelling" || run?.status === "cancelled";
  };

  // A zero exit code is NOT approval. Inspect the work session to decide what the
  // exit actually means (P0 #13 completion rule).
  async function submitReviewBarrierForCompletedTurn(runId: string, workSessionId: string): Promise<boolean> {
    if (!reviewCheckpoints || !reviewWorkflow) return false;
    const session = workSessions.get(workSessionId);
    if (!session) return false;
    let root: string;
    try {
      root = workspaces.getWorkspace(session.workspaceSessionId).root;
    } catch {
      return false;
    }
    const review = await reviewCheckpoints.reviewChanges({
      workspaceId: session.workspaceSessionId,
      root,
      since: "work_session",
      workSessionId,
      markReviewed: false,
    });
    if (cancellationFenced(runId, workSessionId)) return true;
    const barrierRun = agentRegistry.getRun(runId);
    const barrierAttempt = agentRegistry.getLatestDispatchAttemptForRun?.(runId);
    const submitted = await reviewWorkflow.submitForReview({
      workSessionId,
      diff: review.patch,
      diffSha256: createHash("sha256").update(review.patch).digest("hex"),
      snapshotKind: review.snapshotKind,
      snapshotRef: review.snapshotRef,
      snapshotCommit: review.snapshotCommit,
      message: review.result,
      summaryJson: JSON.stringify(review.summary),
      files: review.summary.files,
      changedFiles: review.files,
      additions: review.summary.additions,
      removals: review.summary.removals,
      invocationOrigin: "review_barrier",
      producer: {
        runId,
        attemptNumber: barrierAttempt?.attemptNumber ?? barrierRun?.attemptNumber,
        agentId: barrierAttempt?.agentId ?? barrierRun?.agentId,
        dispatchIdempotencyKey: barrierAttempt?.dispatchIdempotencyKey,
        executionIdentitySha256: barrierAttempt?.executionIdentitySha256,
      },
    }).catch((error: unknown) => {
      if (cancellationFenced(runId, workSessionId)) return undefined;
      throw error;
    });
    if (!submitted) return true;
    // The native path can return immediately after a continuation. Defend
    // against a stale `changes_requested` status surviving that resubmission:
    // a fresh pending submission is authoritative. Do not overwrite feedback
    // that has already been committed for this exact new submission.
    if (cancellationFenced(runId, workSessionId)) return true;
    const postSubmit = workSessions.get(workSessionId);
    if (
      postSubmit?.latestSubmission?.id === submitted.submissionId
      && postSubmit.status !== "awaiting_review"
      && postSubmit.latestFeedback?.submissionId !== submitted.submissionId
    ) {
      workSessions.updateStatus(workSessionId, "awaiting_review");
    }
    if (review.snapshot && typeof reviewCheckpoints.commitReviewedSnapshot === "function") {
      await reviewCheckpoints.commitReviewedSnapshot({ workspaceId: session.workspaceSessionId, root, workSessionId, snapshot: review.snapshot });
    } else {
      await reviewCheckpoints.commitReviewed({ workspaceId: session.workspaceSessionId, root, workSessionId, snapshotCommit: review.snapshotCommit });
    }
    if (cancellationFenced(runId, workSessionId)) return true;
    agentRegistry.updateRun(runId, {
      status: "awaiting_review",
      finishedAt: new Date().toISOString(),
      workerLeaseUntil: null,
    });
    eventStore?.appendEvent({
      type: "worker.turn.completed_review_submitted",
      sessionId: workSessionId,
      payload: { runId, submissionId: submitted.submissionId, submissionNumber: submitted.submissionNumber },
    });
    return true;
  }

  function hasPendingSleepingResumeWait(workSessionId: string): boolean {
    const sqlite = ctx.database?.sqlite;
    if (!sqlite) return false;
    try {
      const waitRow = sqlite.prepare(
        "select 1 from agent_reply_waits where work_session_id = ? and active = 1 and resume_on_reply = 1 limit 1",
      ).get(workSessionId);
      if (waitRow) return true;
      const replyRow = sqlite.prepare(
        "select 1 from agent_message_replies where work_session_id = ? and status in ('pending_delivery', 'dispatching', 'delivering', 'awaiting_acknowledgement') limit 1",
      ).get(workSessionId);
      return Boolean(replyRow);
    } catch {
      return false;
    }
  }

  async function evaluateCompletion(runId: string, workSessionId: string): Promise<void> {
    const session = workSessions.get(workSessionId);
    if (!session || cancellationFenced(runId, workSessionId)) return;
    if (!validWorkSessionPolicy(session.completionPolicy, session.workflowMode)) {
      throw new Error("Invalid persisted work-session policy; reconcile before completion.");
    }
    // Direct sessions may finish without review, but once a submission exists
    // its outstanding review or corrective continuation is authoritative.
    if (!requiresReviewerApproval(session.completionPolicy) && !session.latestSubmission) {
      agentRegistry.updateRun(runId, {
        status: "completed",
        finishedAt: new Date().toISOString(),
        workerLeaseUntil: null,
      });
      // For `agent_completion` sessions, finishing a turn with no active
      // sleeping-resume reply wait naturally completes the work session and
      // releases its workspace modify lease. When a sleeping-resume wait is
      // active (e.g. `kontrol worker ask --resume-on-reply`), the session stays
      // open so ReplyDispatcher can resume attempt N+1 when the reviewer replies.
      if (!TERMINAL_SESSION_STATUSES.has(session.status) && !hasPendingSleepingResumeWait(workSessionId)) {
        workSessions.updateStatus(workSessionId, "completed");
      }
      return;
    }

    // A zero-exit (`completed`) event means the worker process ended. What that
    // MEANS depends entirely on the work-session state — the durable Ralphie
    // table. A zero exit is NOT approval and is NOT automatically a protocol
    // failure; only specific state combinations are.
    switch (session.status) {
      case "approved":
        agentRegistry.updateRun(runId, { status: "approved", finishedAt: new Date().toISOString() });
        break;
      case "rejected":
        agentRegistry.updateRun(runId, { status: "rejected", finishedAt: new Date().toISOString() });
        break;
      case "awaiting_review":
      case "in_review":
      case "review_in_progress":
        // The worker exited AFTER submitting, but BEFORE the reviewer responded.
        // The durable review remains OPEN and the reviewer's verdict is still the
        // only completion criterion — so do NOT destroy the session. Mark the
        // worker attempt detached (resumable) and stop; no terminal agent.run.*
        // event is emitted here.
        agentRegistry.updateRun(runId, {
          status: "awaiting_review",
          finishedAt: new Date().toISOString(),
          workerLeaseUntil: null,
        });
        eventStore?.appendEvent({
          type: "worker.attempt.exited",
          sessionId: workSessionId,
          payload: { runId, resumable: true, reason: "worker exited after submitting review" },
        });
        break;
      case "changes_requested": {
        // If the exiting attempt is the exact attempt that already produced
        // session.latestSubmission (i.e. the reviewer requested changes while
        // this attempt was still finishing its turn), do NOT auto-submit its
        // unchanged tree as a new submission. Mark the attempt finished and
        // emit worker.attempt.exited so the continuation dispatcher wakes up
        // and admits the next attempt cleanly.
        const exitingRun = agentRegistry.getRun(runId);
        const exitingAttemptNumber = exitingRun?.attemptNumber;
        const latestSub = session.latestSubmission;
        const exitingProducedReviewedSubmission = Boolean(
          latestSub
          && latestSub.producerRunId === runId
          && (exitingAttemptNumber === undefined || latestSub.producerAttemptNumber === exitingAttemptNumber),
        );
        if (exitingProducedReviewedSubmission) {
          agentRegistry.updateRun(runId, {
            status: "changes_requested",
            finishedAt: new Date().toISOString(),
            workerLeaseUntil: null,
          });
          eventStore?.appendEvent({
            type: "worker.attempt.exited",
            sessionId: workSessionId,
            payload: {
              runId,
              attemptNumber: exitingAttemptNumber,
              resumable: true,
              reason: "source worker exited after changes were requested",
            },
          });
          break;
        }
        // Native ACP continuations also return as bounded turns. Capture their
        // new exact snapshot before leaving changes_requested; otherwise a
        // successful Hermes correction can never re-enter verification.
        if (await submitReviewBarrierForCompletedTurn(runId, workSessionId)) break;
        agentRegistry.updateRun(runId, { status: "changes_requested", finishedAt: new Date().toISOString(), workerLeaseUntil: null });
        break;
      }
      case "in_progress":
      case "resuming":
        // Native ACP agents are supervised from the outside: when a turn ends,
        // Kontrol owns the review barrier. Capture the current diff and create
        // the review submission instead of requiring the agent to call
        // submit_for_review/await_review_feedback itself.
        if (await submitReviewBarrierForCompletedTurn(runId, workSessionId)) break;
        workSessions.updateStatus(workSessionId, "failed_protocol");
        agentRegistry.updateRun(runId, { status: "failed_protocol", finishedAt: new Date().toISOString() });
        eventStore?.appendEvent({
          type: "agent.run.failed_protocol",
          sessionId: workSessionId,
          payload: { runId, reason: `agent exited zero while session was ${session.status} and Kontrol could not create a review barrier` },
        });
        break;
      default:
        // Anything else (cancelled, failed, failed_protocol, or an unexpected
        // state) is left as-is; a terminal state is never overwritten.
        break;
    }
  }

  return { TERMINAL_SESSION_STATUSES, submitReviewBarrierForCompletedTurn, evaluateCompletion };
}
