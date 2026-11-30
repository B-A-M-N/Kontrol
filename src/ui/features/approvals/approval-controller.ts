/**
 * Policy approval decision controller: idempotent submission with server-side
 * presentation gate identities, generation fencing, and authoritative
 * outcome_unknown reconciliation.
 */
import {
  AmbiguousMutationError,
  callServerToolChecked,
  getStructuredContent,
} from "../../server-tool-call.js";
import {
  bumpApprovalGeneration,
  mergePendingApproval,
  recordApprovalOutcome,
} from "../../session-views.js";
import type {
  ApprovalOutcome,
  PendingApprovalRecord,
  PolicyApprovalView,
  WorkSessionViewState,
} from "../../session-view-types.js";
import { getFeedbackHost } from "../feedback-host.js";
import { acknowledgeApprovalPresentation } from "./approval-presentation.js";

export function describeDecisionOutcome(
  decided: PolicyApprovalView,
  decision: string,
): { approvalId: string; title?: string; outcome: ApprovalOutcome; detail: string } {
  const approvalId = decided.approvalId;
  const title = decided.title ?? decided.tool;
  const effect = decided.options?.find((option) => option.id === decision)?.effect;
  if (effect === "changes_requested") {
    return { approvalId, title, outcome: "changes_requested", detail: `Changes requested — the operation was not approved; revise and retry (${title ?? approvalId}).` };
  }
  if (effect === "deny") {
    return { approvalId, title, outcome: "denied", detail: `Denied — the operation will not run (${title ?? approvalId}).` };
  }
  if (decided.origin === "work_session") {
    return { approvalId, title, outcome: "approved_pending_retry", detail: `Approved — the waiting work-session operation resumes (${title}).` };
  }
  return { approvalId, title, outcome: "approved_pending_retry", detail: `Approved — retry the original tool call to run it (${title}). This is not proof the operation completed.` };
}

export function describeTerminalOutcome(status: {
  approvalId: string;
  status: string;
  consumed?: boolean;
  title?: string;
}): { approvalId: string; title?: string; outcome: ApprovalOutcome; detail: string } | undefined {
  const label = status.title ?? status.approvalId;
  switch (status.status) {
    case "approved":
      return status.consumed
        ? { approvalId: status.approvalId, title: status.title, outcome: "authorization_consumed", detail: `Authorization consumed — the one-shot approval was used (${label}). Execution result not verified; only an execution receipt tied to the operation proves it ran.` }
        : { approvalId: status.approvalId, title: status.title, outcome: "approved_pending_retry", detail: `Approved — retry the original tool call with approvalResumeId set to ${status.approvalId} in the same conversation to run it (${label}). This is not proof the operation completed; query the authoritative outcome instead of repeating the mutation blindly.` };
    case "denied":
      return { approvalId: status.approvalId, title: status.title, outcome: "denied", detail: `Denied — the operation will not run (${label}).` };
    case "expired":
      return { approvalId: status.approvalId, title: status.title, outcome: "expired", detail: `Expired — the approval is no longer actionable (${label}).` };
    case "cancelled":
      return { approvalId: status.approvalId, title: status.title, outcome: "cancelled", detail: `Cancelled — the approval was withdrawn (${label}).` };
    default:
      return undefined;
  }
}

export async function submitPolicyApproval(
  view: WorkSessionViewState,
  approvalId: string,
  decision: string,
): Promise<void> {
  const host = getFeedbackHost();
  if (!host.getApp() || !host.uiMutationsAllowed()) return;
  const approval = view.policyApprovals.get(approvalId);
  if (!approval) return;
  const expectedWorkspaceId = view.workspaceSessionId ?? host.getActiveWorkspaceId();
  if (approval.workspaceId && expectedWorkspaceId && approval.workspaceId !== expectedWorkspaceId) return;
  if (!approval.options?.some((option) => option.id === decision)) return;
  if (approval.uiState === "submitting") return;
  if (approval.presentation && !(await acknowledgeApprovalPresentation(view, approval))) return;
  const clientMutationId = approval.clientMutationId !== undefined && approval.clientMutationDecision === decision
    ? approval.clientMutationId
    : host.newClientMutationId();
  approval.clientMutationId = clientMutationId;
  approval.clientMutationDecision = decision;
  approval.uiState = "submitting";
  approval.error = undefined;
  host.render();
  try {
    await callServerToolChecked({
      name: "provide_policy_approval",
      arguments: {
        approvalId,
        decision,
        clientMutationId,
        ...(approval.presentation ? {
          workspaceId: approval.workspaceId ?? view.workspaceSessionId,
          uiGeneration: approval.presentationUiGeneration,
          deliveryCorrelationId: approval.presentation.deliveryCorrelationId,
          presentationCorrelationId: approval.presentationRuntimeCorrelationId ?? approval.presentation.presentationCorrelationId,
        } : {}),
      },
    });
    const decided = view.policyApprovals.get(approvalId);
    if (decided) {
      decided.uiState = "resolved";
      recordApprovalOutcome(view, describeDecisionOutcome(decided, decision));
    }
    view.policyApprovals.delete(approvalId);
    bumpApprovalGeneration(view.workspaceSessionId);
  } catch (err) {
    const latest = view.policyApprovals.get(approvalId);
    if (latest) {
      latest.uiState = err instanceof AmbiguousMutationError ? "outcome_unknown" : "error";
      latest.error = err instanceof AmbiguousMutationError
        ? "Approval outcome is unknown after a connection interruption. Refresh authoritative approval state before trying again."
        : "Failed to submit approval: " + (err instanceof Error ? err.message : String(err));
      if (!(err instanceof AmbiguousMutationError)) {
        latest.clientMutationId = undefined;
        latest.clientMutationDecision = undefined;
      }
    }
  }
  host.render();
}

export async function reconcilePolicyApproval(view: WorkSessionViewState, approvalId: string): Promise<void> {
  const host = getFeedbackHost();
  if (!host.getApp() || !host.uiMutationsAllowed()) return;
  try {
    const result = await callServerToolChecked({
      name: "list_pending_approvals",
      arguments: { workspaceId: view.workspaceSessionId },
    });
    const pending = getStructuredContent<{ approvals?: PendingApprovalRecord[] }>(result)?.approvals ?? [];
    const current = pending.find((entry) => entry.approvalId === approvalId);
    if (!current) {
      let terminal: ReturnType<typeof describeTerminalOutcome> | undefined;
      let lookupFailed = false;
      try {
        const statusResult = await callServerToolChecked({
          name: "get_approval_status",
          arguments: { approvalId },
        });
        const status = getStructuredContent<{ approval?: {
          approvalId: string; found: boolean; status: string; consumed?: boolean;
        } }>(statusResult)?.approval;
        terminal = status?.found
          ? describeTerminalOutcome({ ...status, title: view.policyApprovals.get(approvalId)?.title })
          : undefined;
      } catch {
        lookupFailed = true;
      }
      if (terminal) {
        recordApprovalOutcome(view, terminal);
        view.policyApprovals.delete(approvalId);
        view.pendingApprovalCount = view.policyApprovals.size;
      } else {
        const kept = view.policyApprovals.get(approvalId);
        if (kept) {
          kept.uiState = "outcome_unknown";
          kept.error = lookupFailed
            ? "Approval status lookup failed. The decision outcome is unknown; refresh again before retrying."
            : "The approval left the pending list with no conclusive status. The decision outcome is unknown; refresh again before retrying.";
        }
      }
    } else {
      mergePendingApproval(view, current, view.workspaceSessionId);
      const refreshed = view.policyApprovals.get(approvalId);
      if (refreshed && refreshed.uiState !== "submitting") {
        refreshed.uiState = "idle";
        refreshed.error = undefined;
        refreshed.clientMutationId = undefined;
        refreshed.clientMutationDecision = undefined;
      }
    }
  } catch (error) {
    const current = view.policyApprovals.get(approvalId);
    if (current) current.error = `Approval status refresh failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  host.render();
}
