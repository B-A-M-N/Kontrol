/**
 * Workspace-event reduction: routes each durable workspace event onto the
 * owning session view (or the workspace approval center) and mutates the
 * session projection accordingly. Extracted verbatim from
 * ui/workspace-app.tsx (P1.4); the active-workspace cell and the
 * outcome-unknown memory are reached through an explicit host binding.
 */
import { approvalCenterId } from "./approval-center.js";
import { bumpApprovalGeneration, newApprovalUiGeneration, noteSubmission, workSessionViews } from "./session-views.js";
import { parsePolicyApprovalOptions } from "./review-feedback.js";
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { workSessionTerminalOutcome } from "../work-session-lifecycle.js";
import { getStructuredContent } from "./server-tool-call.js";
import type {
  AgentActivityEvent,
  ReviewSubmissionView,
  WorkSessionViewState,
} from "./session-view-types.js";
import { deliverPendingReviewMessages } from "./review-thread-delivery.js";
import { createMcpAppsReviewHostAdapter } from "../review-thread/host-adapter.js";
import { clearCancelSessionState } from "./features/session-controls/cancel-controller.js";
import { clearHandoffSessionState } from "./features/session-controls/handoff-controller.js";

/** Lifecycle events invalidate the server-authored action projection. Mark it
 * stale and ask for a bounded authoritative refresh; never re-implement the
 * server rules inside the reducer. Heartbeats and output deltas never call this. */
function markReviewerActionsStale(view: WorkSessionViewState): void {
  view.reviewerActionsStale = true;
  host.requestReviewerActionsRefresh?.(view);
}

const HANDOFF_STATES = new Set(["requested", "quiescing_source", "destination_ready", "committed", "retry_safe", "reconciliation_required", "blocked", "aborted"]);

export interface ReducerHost {
  getApp(): App | null;
  refreshMission(view: WorkSessionViewState): Promise<void>;
  callServerToolChecked(request: { name: string; arguments: Record<string, unknown> }): Promise<CallToolResult>;
  getActiveWorkspaceId(): string | null;
  messageMutationOutcomeUnknown: Set<string>;
  /** Ask the coordinator to rehydrate an authoritative snapshot after a
   * lifecycle event invalidated the cached action projection. */
  requestReviewerActionsRefresh?(view: WorkSessionViewState): void;
  render(): void;
  setErrorMessage(v: string | null): void;
}

let host: ReducerHost;
export function setReducerHost(next: ReducerHost): void {
  host = next;
}

const REVIEW_DELIVERY_TRIGGER_EVENTS = new Set([
  "review.thread.activated",
  "review.thread.reattached",
  "review.thread.delivery_requeued",
  "review.submitted",
  "review.handoff.ready",
  "review.handoff.created",
  "reviewer.invocation.ready",
]);

export async function deliverQueuedReviewMessages(): Promise<void> {
  const app = host.getApp();
  // A missing capability means this host cannot be used as the delivery
  // channel. Keep packets queued and make no claim that the reviewer saw them.
  if (!app) return;
  const adapter = createMcpAppsReviewHostAdapter(app);
  // K-O28-004 regression fix: `capabilities` is a function; the o28 commit
  // read `.sendMessage` off the function object (always undefined), so every
  // drain short-circuited and queued review packets were never claimed.
  if (!adapter.capabilities().sendMessage) {
    host.setErrorMessage("Host transport blocker: this MCP App host does not support App.sendMessage(); queued review messages remain pending until an eligible reviewer surface attaches.");
    host.render();
    return;
  }
  await deliverPendingReviewMessages({
    adapter,
    callTool: host.callServerToolChecked,
    onUncertain: (message) => { host.setErrorMessage(message); host.render(); },
  });
}

export function workspaceEventTargetSessionId(event: AgentActivityEvent): string {
  const isApprovalEvent = event.type === "policy.approval_requested"
    || event.type === "approval.requested"
    || event.type === "reviewer.approval_attention.ready"
    || event.type === "policy.approval.provided"
    || event.type === "approval.resolved";
  const eventWorkSessionId = typeof event.payload?.workSessionId === "string"
    ? event.payload.workSessionId
    : undefined;
  // Direct approvals have no work-session authority. Keep them in the
  // workspace-scoped approval center (P0.4) even when another work session is
  // selected; fall back to the watcher's workspace since the event itself
  // only carries its own workspaceSessionId.
  if (eventWorkSessionId) return eventWorkSessionId;
  if (isApprovalEvent) return approvalCenterId(event.workspaceSessionId ?? host.getActiveWorkspaceId() ?? "");
  return event.sessionId;
}


export function reduceWorkSessionEvent(sessionId: string, event: AgentActivityEvent): void {
  // K-O28-004: Schedule durable review-message queue draining BEFORE checking
  // whether a session card has hydrated. The UI card is a projection, never a
  // prerequisite for review delivery.
  if (REVIEW_DELIVERY_TRIGGER_EVENTS.has(event.type)) {
    void deliverQueuedReviewMessages().catch((error) => {
      host.setErrorMessage(`Could not deliver queued review submissions to this WebUI context: ${error instanceof Error ? error.message : String(error)}`);
      host.render();
    });
  }
  const view = workSessionViews.get(sessionId);
  if (!view) {
    return;
  }
  // The server's snapshot+cursor handoff and reconnects are deliberately
  // idempotent. Never duplicate an already-applied durable event if a host
  // retries a tool call or returns an overlapping page.
  if (event.seq > 0 && event.seq <= view.lastSeq) return;
  view.lastSeq = Math.max(view.lastSeq, event.seq);

  // Heartbeats are connection health, not user activity. Keep the timestamp
  // available to the status surface without filling the primary timeline.
  if (event.type === "agent.run.heartbeat") {
    view.lastHeartbeatAt = event.createdAt;
    return;
  }
  view.updatedAt = event.createdAt;
  // Lifecycle-affecting events invalidate the projection; heartbeat/output
  // traffic never does. The authoritative snapshot is refreshed once (bounded)
  // by the coordinator, not recomputed from duplicated rules here.
  if (event.type === "review.submitted"
    || event.type === "review.feedback.provided"
    || event.type.startsWith("continuation.")
    || event.type === "agent.run.cancellation_requested"
    || event.type === "agent.run.cancelled"
    || event.type.startsWith("session.handoff")
    || event.type.startsWith("review.route.")) {
    markReviewerActionsStale(view);
  }
  const attemptCompletion = event.type === "agent.run.completed" || event.type === "work_session.completed";
  // Agent-completion still needs the authoritative row: an attempt can end
  // with a durable reply wait open, and older hosts may omit the policy.
  if (attemptCompletion && (view.completionPolicy === undefined || view.completionPolicy === "agent_completion")) {
    markReviewerActionsStale(view);
  }
  const terminalOutcome = attemptCompletion ? undefined : workSessionTerminalOutcome(event.type, view.completionPolicy);

  // Coalesce adjacent transcript fragments so a fast agent does not turn each
  // 250ms flush into a separate visible activity row.
  const previous = view.activity.at(-1);
  if (previous && previous.type === event.type && (event.type === "agent.run.output_delta" || event.type === "agent.run.thought_delta")) {
    previous.payload = {
      ...previous.payload,
      text: `${String(previous.payload?.text ?? "")}${String(event.payload?.text ?? "")}`.slice(-4000),
    };
    previous.createdAt = event.createdAt;
  } else {
    view.activity.push(event);
    if (view.activity.length > 200) view.activity.shift();
  }

  if (event.type === "review.submitted") {
    const submissionId = String(event.payload?.submissionId ?? "");
    view.status = "awaiting_review";
    void host.refreshMission(view);
    // Auto-fetch the full submission card from the agent's submit_for_review
    // invocation (which occurred in CRUSH's MCP connection, not this iframe).
    if (submissionId && host.getApp()) {
      // Install an immediate placeholder so a newer review cannot be hidden
      // behind a slow detail fetch. The async response below is still guarded
      // by the same (reviewEpoch, submissionNumber) authority tuple.
      noteSubmission(view, {
        submissionId,
        sessionId,
        submissionNumber: Number(event.payload?.submissionNumber ?? 0),
        reviewEpoch: typeof event.payload?.reviewEpoch === "number" ? event.payload.reviewEpoch : undefined,
        status: "pending",
        files: [],
        patch: "",
        fileCount: 0,
        additions: Number(event.payload?.additions ?? 0),
        removals: Number(event.payload?.removals ?? 0),
        diffSha256: typeof event.payload?.diffSha256 === "string" ? event.payload.diffSha256 : undefined,
      });
      void host.callServerToolChecked({ name: "get_review_submission", arguments: { sessionId, submissionId } })
        .then((res) => {
          const sc = getStructuredContent<{
            submissionId: string;
            status: string;
            files: ReviewSubmissionView["files"];
            fileCount: number;
            patch: string;
            additions: number;
            removals: number;
            submissionNumber: number;
            diffSha256?: string;
            reviewEpoch?: number;
          } & { summary?: ReviewSubmissionView }>(res);
          if (!sc) return;
          const card = (res as { _meta?: { card?: { summary?: ReviewSubmissionView; files?: ReviewSubmissionView["files"]; payload?: { patch: string } } } })._meta?.card;
          const view2 = workSessionViews.get(sessionId);
          if (!view2) return;
          const fetchedSubmission: ReviewSubmissionView = {
            submissionId,
            sessionId,
            submissionNumber: Number(event.payload?.submissionNumber ?? sc.submissionNumber ?? 0),
            reviewEpoch: typeof card?.summary?.reviewEpoch === "number"
              ? card.summary.reviewEpoch
              : typeof sc.reviewEpoch === "number" ? sc.reviewEpoch : undefined,
            status: sc.status,
            files: sc.files ?? card?.files ?? [],
            patch: sc.patch ?? card?.payload?.patch ?? "",
            fileCount: Number(sc.fileCount ?? sc.files?.length ?? card?.files?.length ?? 0),
            additions: card?.summary?.additions ?? sc.additions ?? 0,
            removals: card?.summary?.removals ?? sc.removals ?? 0,
            message: card?.summary?.message,
            diffSha256: typeof card?.summary?.diffSha256 === "string"
              ? card.summary.diffSha256
              : typeof sc.diffSha256 === "string" ? sc.diffSha256 : undefined,
            coverage: card?.summary?.coverage
              ?? (typeof (sc as { coverage?: ReviewSubmissionView["coverage"] }).coverage === "object"
                ? (sc as { coverage?: ReviewSubmissionView["coverage"] }).coverage
                : undefined),
          };
          noteSubmission(view2, fetchedSubmission);
          host.render();
        })
        .catch((err) => {
          // P1 #11: surface the failure to load submission details rather than
          // silently leaving a blank card (which would mask a worker/transport
          // failure).
          const failedView = workSessionViews.get(sessionId);
          if (failedView) {
            failedView.notice = {
              tone: "error",
              message: "Failed to load submission details: " + (err instanceof Error ? err.message : String(err)),
            };
          } else {
            host.setErrorMessage("Failed to load submission details: " + (err instanceof Error ? err.message : String(err)));
          }
          host.render();
        });
    }
  } else if (event.type === "review.feedback.provided") {
    const sid = String(event.payload?.submissionId ?? view.activeSubmissionId ?? "");
    if (sid && view.submissions.has(sid)) view.feedbackStateBySubmission.set(sid, "submitted");
    const verdict = String(event.payload?.verdict ?? "");
    if (verdict === "changes_requested") view.status = "changes_requested";
    else if (verdict === "approve") view.status = "approved";
    else if (verdict === "reject") view.status = "rejected";
    view.feedbackMessage = "Feedback submitted. The waiting agent has been notified.";
  } else if (event.type === "continuation.created") {
    view.status = "continuation_queued";
  } else if (event.type === "continuation.delivered") {
    view.status = "resuming";
  } else if (event.type === "continuation.dispatch_attention") {
    view.status = "continuation_attention_required";
    view.feedbackMessage = "Continuation dispatch needs reviewer attention. Inspect the work session and redrive after resolving the reported failure.";
  } else if (event.type === "continuation.redriven") {
    view.status = "continuation_queued";
    view.feedbackMessage = "Continuation dispatch redriven by the reviewer.";
  } else if (event.type === "continuation.superseded") {
    view.status = "awaiting_resume";
  } else if (event.type === "worker.attempt.failed" || event.type === "worker.attempt.exited") {
    view.status = "awaiting_resume";
  } else if (event.type === "agent.run.cancellation_requested") {
    view.status = "cancelling";
  } else if (event.type === "agent.run.cancelled") {
    clearCancelSessionState(sessionId);
    view.status = terminalOutcome?.status ?? "cancelled";
  } else if (terminalOutcome) {
    view.status = terminalOutcome.status;
  } else if (event.type === "reviewer.approval_attention.ready") {
    // Attention is a non-authoritative wake-up only. Rehydrate the actual
    // approval card through the reviewer-gated Approval Center tools.
    host.render();
  } else if (event.type === "policy.approval_requested" || event.type === "approval.requested") {
    const approvalId = String(event.payload?.approvalId ?? "");
    if (approvalId) {
      view.policyApprovals.set(approvalId, {
        approvalId,
        workspaceId: typeof event.payload?.workspaceId === "string" ? event.payload.workspaceId : undefined,
        workSessionId: typeof event.payload?.workSessionId === "string" ? event.payload.workSessionId : undefined,
        tool: String(event.payload?.tool ?? "tool"),
        path: typeof event.payload?.path === "string" ? event.payload.path : undefined,
        command: typeof event.payload?.command === "string" ? event.payload.command : undefined,
        approvalKey: typeof event.payload?.approvalKey === "string" ? event.payload.approvalKey : undefined,
        matchedPattern: typeof event.payload?.matchedPattern === "string" ? event.payload.matchedPattern : undefined,
        origin: event.payload?.origin === "work_session" ? "work_session" : "direct_mcp",
        conversationId: typeof event.payload?.conversationId === "string" ? event.payload.conversationId : undefined,
        requestedAt: typeof event.payload?.requestedAt === "string" ? event.payload.requestedAt : event.createdAt,
        expiresAt: typeof event.payload?.expiresAt === "string" ? event.payload.expiresAt : undefined,
        options: parsePolicyApprovalOptions(event.payload?.options),
        presentation: { state: "pending" },
        presentationUiGeneration: newApprovalUiGeneration(approvalId),
      });
      // A newly requested approval is newer than any listing already in
      // flight; fence that listing from erasing it (spec item 2).
      bumpApprovalGeneration(
        typeof event.payload?.workspaceId === "string" ? event.payload.workspaceId : view.workspaceSessionId,
      );
      view.pendingApprovalCount = view.policyApprovals.size;
    }
  } else if (event.type === "policy.approval.provided" || event.type === "approval.resolved") {
    const approvalId = String(event.payload?.approvalId ?? "");
    if (approvalId) {
      view.policyApprovals.delete(approvalId);
      // A resolution is a local decision too: a listing that predates it must
      // not resurrect the resolved row, and a fresh listing may delete it.
      bumpApprovalGeneration(view.workspaceSessionId);
      view.pendingApprovalCount = view.policyApprovals.size;
    }
  } else if (event.type === "agent.message.posted") {
    const messageId = String(event.payload?.messageId ?? "");
    const kind = String(event.payload?.kind ?? "note");
    // Only gating kinds (questions/blockers) go into the open-messages tray;
    // findings/artifacts/notes remain in the activity feed as records.
    if (messageId && String(event.payload?.status ?? "") === "open" && (kind === "clarification_request" || kind === "blocker")) {
      view.openMessages.set(messageId, {
        messageId,
        kind,
        author: typeof event.payload?.author === "string" ? event.payload.author : undefined,
        title: typeof event.payload?.title === "string" ? event.payload.title : undefined,
        body: typeof event.payload?.body === "string" ? event.payload.body : undefined,
        status: "open",
        runId: typeof event.payload?.runId === "string" ? event.payload.runId : undefined,
        createdAt: typeof event.payload?.createdAt === "string" ? event.payload.createdAt : event.createdAt,
      });
      view.unresolvedMessageCount = [...view.openMessages.values()].filter((message) => message.status === "open").length;
    }
  } else if (event.type === "reviewer.browser_turn.leased"
    || event.type === "reviewer.browser_turn.transition"
    || event.type === "reviewer.browser_turn.terminal"
    || event.type === "reviewer.browser_turn.settled") {
    const attemptId = String(event.payload?.attemptId ?? "");
    if (attemptId) {
      const status = event.type === "reviewer.browser_turn.leased" ? "leased"
        : event.type === "reviewer.browser_turn.transition" ? String(event.payload?.to ?? "transition")
        : event.type === "reviewer.browser_turn.terminal" ? "terminal"
        : "settled";
      view.browserTurnStatus.set(attemptId, { status, updatedAt: event.createdAt });
      host.render();
    }
  } else if (event.type === "review.handoff.superseded") {
    void deliverQueuedReviewMessages().catch((error) => {
      host.setErrorMessage(`Could not resync queued review submissions after supersede: ${error instanceof Error ? error.message : String(error)}`);
      host.render();
    });
  } else if (event.type === "review.handoff.created") {
    void deliverQueuedReviewMessages().catch((error) => {
      host.setErrorMessage(`Could not deliver the review submission to this WebUI context: ${error instanceof Error ? error.message : String(error)}`);
      host.render();
    });
  } else if (event.type === "review.thread.activated"
    || event.type === "review.thread.reattached"
    || event.type === "review.thread.delivery_requeued"
    || event.type === "review.thread.delivery_queued") {
    void deliverQueuedReviewMessages().catch((error) => {
      host.setErrorMessage(`Could not deliver queued review submissions to this WebUI context: ${error instanceof Error ? error.message : String(error)}`);
      host.render();
    });
  } else if (event.type === "agent.message.resolved") {
    const messageId = String(event.payload?.messageId ?? "");
    if (messageId) {
      view.openMessages.delete(messageId);
      host.messageMutationOutcomeUnknown.delete(messageId);
      view.unresolvedMessageCount = [...view.openMessages.values()].filter((message) => message.status === "open").length;
    }
  } else if (event.type === "agent.message.reply_accepted"
    || event.type === "agent.message.reply_delivery_state"
    || event.type === "agent.message.reply_acknowledged") {
    const messageId = String(event.payload?.messageId ?? "");
    const message = view.openMessages.get(messageId);
    if (message) {
      message.status = "resolved";
      message.replyId = typeof event.payload?.replyId === "string" ? event.payload.replyId : message.replyId;
      message.replyStatus = event.type === "agent.message.reply_acknowledged"
        ? "acknowledged"
        : typeof event.payload?.status === "string" ? event.payload.status : "pending_delivery";
      message.replyBody = typeof event.payload?.replyBody === "string" ? event.payload.replyBody : message.replyBody;
      message.replyDeliveryAttemptNumber = typeof event.payload?.deliveryAttemptNumber === "number"
        ? event.payload.deliveryAttemptNumber
        : message.replyDeliveryAttemptNumber;
      message.replyDestinationAgentId = typeof event.payload?.destinationAgentId === "string"
        ? event.payload.destinationAgentId
        : message.replyDestinationAgentId;
      message.replyDestinationAgentName = typeof event.payload?.destinationAgentName === "string"
        ? event.payload.destinationAgentName
        : message.replyDestinationAgentName;
      host.messageMutationOutcomeUnknown.delete(messageId);
      view.unresolvedMessageCount = [...view.openMessages.values()].filter((entry) => entry.status === "open").length;
    }
    if (event.type === "agent.message.reply_accepted") view.notice = { tone: "info", message: "Reply queued for delivery; worker acknowledgement is pending." };
  } else if (event.type === "session.handoff" || event.type === "session.handoff.state") {
    // Only the agent handling the NEXT continuation changes; the run identity
    // and all durable history are preserved. Surface the real transfer state,
    // not a premature "handed off" claim.
    const p = event.payload ?? {};
    const toAgent = String(p.toAgent ?? view.handoffTransfer?.toAgent ?? "");
    const transferId = typeof p.transferId === "string" ? p.transferId : view.handoffTransfer?.transferId;
    const rawState = typeof p.state === "string"
      ? p.state
      : event.type === "session.handoff" ? "requested" : undefined;
    const state = rawState && HANDOFF_STATES.has(rawState) ? rawState : undefined;
    if (transferId && toAgent && state) {
      view.handoffTransfer = {
        transferId,
        ...(typeof p.fromAgent === "string" ? { fromAgent: p.fromAgent }
          : view.handoffTransfer?.fromAgent ? { fromAgent: view.handoffTransfer.fromAgent } : {}),
        toAgent,
        ...(typeof p.toAgentId === "string" ? { toAgentId: p.toAgentId } : {}),
        state: state as NonNullable<WorkSessionViewState["handoffTransfer"]>["state"],
        ...(typeof p.detail === "string" ? { detail: p.detail } : {}),
        updatedAt: event.createdAt,
      };
    }
    if (state === "committed" || state === "retry_safe" || state === "blocked") clearHandoffSessionState(sessionId);
    const label: Record<string, string> = {
      requested: "Requested",
      quiescing_source: "Waiting for source worker to quiesce",
      destination_ready: "Destination accepted transfer",
      committed: "Complete",
      retry_safe: "Safe to retry",
      reconciliation_required: "Reconciliation required",
      blocked: "Blocked",
    };
    const detail = typeof p.detail === "string" && p.detail ? ` — ${p.detail}` : "";
    view.notice = {
      tone: state === "blocked" || state === "reconciliation_required" ? "warning" : "info",
      message: state === "requested"
        ? `Handoff to ${toAgent || "another agent"} requested.`
        : `Handoff to ${toAgent || "another agent"} — ${label[state ?? "requested"] ?? state}${detail}.`,
    };
    host.render();
  }
}

// ── Agent submit bar ─────────────────────────────────

