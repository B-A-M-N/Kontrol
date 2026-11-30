/**
 * Policy approval presentation protocol (report + acknowledge) and wire parsers.
 * Strictly mirrors the server's durable approval-presentation contract; no
 * speculative client-only capability types.
 */
import { callServerToolChecked, getStructuredContent } from "../../server-tool-call.js";
import { newApprovalUiGeneration, workSessionViews } from "../../session-views.js";
import type { PolicyApprovalView, WorkSessionViewState } from "../../session-view-types.js";
import { getFeedbackHost } from "../feedback-host.js";

export async function reportApprovalPresentation(
  view: WorkSessionViewState,
  approval: PolicyApprovalView,
): Promise<boolean> {
  const host = getFeedbackHost();
  if (!host.getApp() || !host.uiMutationsAllowed()) return false;
  const currentView = workSessionViews.get(view.workSessionId);
  const currentApproval = currentView?.policyApprovals.get(approval.approvalId);
  if (!currentApproval || currentApproval.presentationUiGeneration !== approval.presentationUiGeneration) {
    return false;
  }
  const presentation = approval.presentation;
  if (!presentation?.deliveryCorrelationId || !presentation.reviewerContextId) return false;
  if (!["delivery_pending", "presented", "acknowledged"].includes(presentation.state)) return false;
  const uiGeneration = approval.presentationUiGeneration ?? newApprovalUiGeneration(approval.approvalId);
  approval.presentationUiGeneration = uiGeneration;
  if (approval.presentationReportedGeneration === uiGeneration && approval.presentationRuntimeCorrelationId) return true;
  try {
    const result = await callServerToolChecked({
      name: "report_approval_presentation",
      arguments: {
        approvalId: approval.approvalId,
        workspaceId: approval.workspaceId ?? view.workspaceSessionId,
        reviewerContextId: presentation.reviewerContextId,
        uiGeneration,
        deliveryCorrelationId: presentation.deliveryCorrelationId,
      },
    });
    const projected = getStructuredContent<{ presentation?: PolicyApprovalView["presentation"] }>(result)?.presentation;
    if (!projected) return false;
    approval.presentation = projected;
    approval.presentationReportedGeneration = uiGeneration;
    approval.presentationRuntimeCorrelationId = projected.presentationCorrelationId;
    approval.presentationError = undefined;
    host.scheduleRender();
    return true;
  } catch (error) {
    approval.presentationError = `Approval presentation could not be recorded: ${error instanceof Error ? error.message : String(error)}`;
    host.scheduleRender();
    return false;
  }
}

export async function acknowledgeApprovalPresentation(
  view: WorkSessionViewState,
  approval: PolicyApprovalView,
): Promise<boolean> {
  const host = getFeedbackHost();
  if (!approval.presentation) return true;
  const uiGeneration = approval.presentationUiGeneration ?? newApprovalUiGeneration(approval.approvalId);
  approval.presentationUiGeneration = uiGeneration;
  if (approval.presentationAcknowledgedGeneration === uiGeneration) return true;
  if (!await reportApprovalPresentation(view, approval)) return false;
  const presentation = approval.presentation;
  const presentationCorrelationId = approval.presentationRuntimeCorrelationId;
  if (!presentation?.deliveryCorrelationId || !presentation.reviewerContextId || !presentationCorrelationId) return false;
  try {
    const result = await callServerToolChecked({
      name: "acknowledge_approval_presentation",
      arguments: {
        approvalId: approval.approvalId,
        workspaceId: approval.workspaceId ?? view.workspaceSessionId,
        reviewerContextId: presentation.reviewerContextId,
        uiGeneration,
        deliveryCorrelationId: presentation.deliveryCorrelationId,
        presentationCorrelationId,
      },
    });
    const projected = getStructuredContent<{ presentation?: PolicyApprovalView["presentation"] }>(result)?.presentation;
    if (!projected) return false;
    approval.presentation = projected;
    approval.presentationAcknowledgedGeneration = uiGeneration;
    approval.presentationError = undefined;
    host.scheduleRender();
    return true;
  } catch (error) {
    approval.presentationError = `Approval presentation could not be acknowledged: ${error instanceof Error ? error.message : String(error)}`;
    host.scheduleRender();
    return false;
  }
}

export function parseApprovalPresentation(value: unknown): PolicyApprovalView["presentation"] {
  if (!value || typeof value !== "object") return undefined;
  const obj = value as Record<string, unknown>;
  const states = ["pending", "delivery_pending", "presented", "acknowledged", "decision_committed", "expired", "presentation_unavailable", "recovery_exhausted"];
  if (typeof obj.state !== "string" || !states.includes(obj.state)) return undefined;
  return {
    state: obj.state as NonNullable<PolicyApprovalView["presentation"]>["state"],
    reviewerContextId: typeof obj.reviewerContextId === "string" ? obj.reviewerContextId : undefined,
    deliveryCorrelationId: typeof obj.deliveryCorrelationId === "string" ? obj.deliveryCorrelationId : undefined,
    deliveryRequestedAt: typeof obj.deliveryRequestedAt === "string" ? obj.deliveryRequestedAt : undefined,
    presentedAt: typeof obj.presentedAt === "string" ? obj.presentedAt : undefined,
    presentationCorrelationId: typeof obj.presentationCorrelationId === "string" ? obj.presentationCorrelationId : undefined,
    uiGeneration: typeof obj.uiGeneration === "string" ? obj.uiGeneration : undefined,
    acknowledgedAt: typeof obj.acknowledgedAt === "string" ? obj.acknowledgedAt : undefined,
    decisionCommittedAt: typeof obj.decisionCommittedAt === "string" ? obj.decisionCommittedAt : undefined,
    expiredAt: typeof obj.expiredAt === "string" ? obj.expiredAt : undefined,
    unavailableReason: typeof obj.unavailableReason === "string" ? obj.unavailableReason : undefined,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : undefined,
  };
}

export function parsePolicyApprovalOptions(value: unknown): PolicyApprovalView["options"] {
  if (!Array.isArray(value)) return undefined;
  const options = value.flatMap((entry): NonNullable<PolicyApprovalView["options"]> => {
    if (!entry || typeof entry !== "object") return [];
    const obj = entry as Record<string, unknown>;
    if (typeof obj.id !== "string" || typeof obj.label !== "string") return [];
    const effect = obj.effect === "approve" || obj.effect === "deny" || obj.effect === "changes_requested" ? obj.effect : undefined;
    if (!effect) return [];
    const scope = obj.scope === "once" || obj.scope === "work_session" || obj.scope === "workspace" ? obj.scope : undefined;
    return [{ id: obj.id, label: obj.label, effect, scope }];
  });
  return options.length > 0 ? options : undefined;
}
