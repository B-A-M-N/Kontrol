/**
 * First-class Human Decisions / Review Center feature.
 *
 * Aggregates pending human decisions across an active workspace into one
 * unified presentation inbox while preserving distinct backend authorities:
 *   - ReviewDecision (work-session submissions awaiting Approve / Request Changes / Reject)
 *   - PolicyApprovalDecision (tool / agent permission approvals)
 *   - AgentInputDecision (open clarification / blocker questions from workers)
 */
import { element } from "../../ui-dom.js";
import { isApprovalCenterId } from "../../approval-center.js";
import { workSessionViews } from "../../session-views.js";
import type {
  AgentMessageView,
  PolicyApprovalView,
  ReviewSubmissionView,
  WorkSessionViewState,
} from "../../session-view-types.js";

export interface ReviewDecision {
  kind: "review_decision";
  id: string;
  workSessionId: string;
  workspaceSessionId: string;
  title: string;
  agentLabel: string;
  modelLabel?: string;
  attemptLabel?: string;
  submission?: ReviewSubmissionView;
  view: WorkSessionViewState;
}

export interface PolicyApprovalDecision {
  kind: "policy_approval";
  id: string;
  workSessionId: string;
  workspaceSessionId: string;
  approval: PolicyApprovalView;
  view: WorkSessionViewState;
}

export interface AgentInputDecision {
  kind: "agent_input";
  id: string;
  workSessionId: string;
  workspaceSessionId: string;
  message: AgentMessageView;
  view: WorkSessionViewState;
}

export type PendingHumanDecision =
  | ReviewDecision
  | PolicyApprovalDecision
  | AgentInputDecision;

/** Collect all pending human decisions for the active workspace, ordered by
 * urgency: policy approvals -> pending reviews -> open agent questions. */
export function collectPendingHumanDecisions(activeWorkspaceId: string | null | undefined): PendingHumanDecision[] {
  if (!activeWorkspaceId) return [];
  const decisions: PendingHumanDecision[] = [];
  const seenApprovals = new Set<string>();

  for (const view of workSessionViews.values()) {
    if (view.workspaceSessionId !== activeWorkspaceId) continue;

    for (const approval of view.policyApprovals.values()) {
      if (seenApprovals.has(approval.approvalId)) continue;
      seenApprovals.add(approval.approvalId);
      decisions.push({
        kind: "policy_approval",
        id: approval.approvalId,
        workSessionId: view.workSessionId,
        workspaceSessionId: activeWorkspaceId,
        approval,
        view,
      });
    }

    if (!isApprovalCenterId(view.workSessionId) && view.status === "awaiting_review") {
      const submission = view.activeSubmissionId ? view.submissions.get(view.activeSubmissionId) : undefined;
      decisions.push({
        kind: "review_decision",
        id: submission?.submissionId ?? view.workSessionId,
        workSessionId: view.workSessionId,
        workspaceSessionId: activeWorkspaceId,
        title: view.title ?? "Work session review",
        agentLabel: view.execution?.agentName ?? view.submittedBy ?? "agent",
        modelLabel: [view.execution?.provider, view.execution?.model].filter(Boolean).join(" / ") || undefined,
        attemptLabel: view.execution ? `${view.execution.agentId || view.execution.agentName} · attempt ${view.execution.attemptNumber}` : undefined,
        submission,
        view,
      });
    }

    for (const msg of view.openMessages.values()) {
      if (msg.status !== "open" || msg.replyId) continue;
      decisions.push({
        kind: "agent_input",
        id: msg.messageId,
        workSessionId: view.workSessionId,
        workspaceSessionId: activeWorkspaceId,
        message: msg,
        view,
      });
    }
  }

  return decisions;
}

export function renderDecisionCenterSummary(
  decisions: PendingHumanDecision[],
  callbacks: {
    onSelectSession: (workSessionId: string) => void;
  },
): HTMLElement | null {
  if (decisions.length === 0) return null;
  const panel = element("section", {
    className: "decision-center-panel",
    ariaLabel: "Human decisions required",
  });
  panel.dataset.decisionCount = String(decisions.length);
  panel.append(
    element("div", {
      className: "agent-activity-header decision-center-header",
      text: `Human decisions required · ${decisions.length}`,
    }),
  );
  const list = element("div", { className: "decision-center-list" });
  for (const decision of decisions) {
    const card = element("article", { className: `decision-center-item decision-${decision.kind}` });
    if (decision.kind === "policy_approval") {
      card.append(
        element("div", { className: "decision-kind-badge", text: "Permission required" }),
        element("div", { className: "decision-title", text: decision.approval.title ?? decision.approval.tool }),
        element("div", { className: "decision-meta", text: decision.approval.command ?? decision.approval.path ?? decision.approval.tool }),
      );
      const btn = element("button", { className: "notice-action", type: "button", text: "Open approval" });
      btn.addEventListener("click", () => callbacks.onSelectSession(decision.workSessionId));
      card.append(btn);
    } else if (decision.kind === "review_decision") {
      const diffStats = decision.submission
        ? `Submission #${decision.submission.submissionNumber} · +${decision.submission.additions} / -${decision.submission.removals}`
        : "Awaiting review";
      card.append(
        element("div", { className: "decision-kind-badge", text: "Review required" }),
        element("div", { className: "decision-title", text: decision.title }),
        element("div", {
          className: "decision-meta",
          text: [decision.agentLabel, decision.modelLabel, decision.attemptLabel, diffStats].filter(Boolean).join(" · "),
        }),
      );
      const btn = element("button", { className: "notice-action", type: "button", text: "Review submission" });
      btn.addEventListener("click", () => callbacks.onSelectSession(decision.workSessionId));
      card.append(btn);
    } else {
      card.append(
        element("div", { className: "decision-kind-badge", text: "Agent needs input" }),
        element("div", { className: "decision-title", text: decision.message.title ?? "Worker question" }),
        element("div", { className: "decision-meta", text: decision.message.body ?? "" }),
      );
      const btn = element("button", { className: "notice-action", type: "button", text: "Reply" });
      btn.addEventListener("click", () => callbacks.onSelectSession(decision.workSessionId));
      card.append(btn);
    }
    list.append(card);
  }
  panel.append(list);
  return panel;
}
