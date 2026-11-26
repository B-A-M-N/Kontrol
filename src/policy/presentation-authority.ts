/**
 * Server-side approval presentation lifecycle authority shared between
 * MCP tools (`report_approval_presentation`, `acknowledge_approval_presentation`)
 * and native-surface host actions.
 */
import type { ApprovalPresentationMetadata } from "../native-surface/projector.js";
import {
  approvalOwnedByAnotherContext,
  approvalPresentationProjection,
  authorityErrorResponse,
  isReviewer,
  resolvePolicyReviewerAuthority,
  reviewerPresentationContextId,
} from "./reviewer-authority.js";
import type { PolicyToolConfig } from "./types.js";

export function resolveApprovalPresentationForNativeSurface(
  config: PolicyToolConfig,
  approvalId: string,
  fallbackWorkspaceId?: string,
): ApprovalPresentationMetadata | undefined {
  const authority = resolvePolicyReviewerAuthority(config);
  if (authority.kind === "none") return undefined;
  const pending = config.policyEngine.getPendingApprovals().find((candidate) => candidate.id === approvalId);
  const durable = config.approvalRequests?.get(approvalId);
  const workspaceId = pending?.workspaceId ?? durable?.workspaceSessionId ?? fallbackWorkspaceId;
  if (!workspaceId) return undefined;
  const approvalOwnerContextId = pending?.ownerContextId ?? durable?.ownerContextId;
  if (approvalOwnedByAnotherContext(config, authority, approvalOwnerContextId)) {
    return undefined;
  }
  const existing = config.approvalRequests?.getPresentation(approvalId);
  const presentation = existing?.deliveryCorrelationId
    ? existing
    : (config.approvalRequests?.markDeliveryPending(approvalId, workspaceId) ?? existing);
  const reviewerContextId = reviewerPresentationContextId(config, authority);
  return {
    workspaceId,
    ...(reviewerContextId ? { reviewerContextId } : {}),
    ...(presentation?.deliveryCorrelationId ? { deliveryCorrelationId: presentation.deliveryCorrelationId } : {}),
    ...(presentation?.presentationCorrelationId ? { presentationCorrelationId: presentation.presentationCorrelationId } : {}),
    ...(presentation?.uiGeneration ? { uiGeneration: presentation.uiGeneration } : {}),
    state: presentation?.state ?? "pending",
    presentationRequired: config.requireApprovalPresentation !== false,
  };
}

export function reportApprovalPresentationAuthority(
  config: PolicyToolConfig,
  input: {
    approvalId: string;
    workspaceId: string;
    reviewerContextId: string;
    uiGeneration: string;
    deliveryCorrelationId: string;
  },
) {
  const { approvalId, workspaceId, reviewerContextId, uiGeneration, deliveryCorrelationId } = input;
  if (!isReviewer(config.principalRole)) {
    return {
      content: [{ type: "text" as const, text: "Forbidden: report_approval_presentation requires reviewer authority." }],
      isError: true as const,
    };
  }
  const authority = resolvePolicyReviewerAuthority(config);
  if (authority.kind === "none") return authorityErrorResponse(authority);
  if (!config.approvalRequests) {
    return {
      content: [{ type: "text" as const, text: "Approval presentation storage is unavailable." }],
      isError: true as const,
    };
  }
  const expectedReviewerContextId = reviewerPresentationContextId(config, authority);
  if (!expectedReviewerContextId || reviewerContextId !== expectedReviewerContextId) {
    return {
      content: [{ type: "text" as const, text: "Forbidden: approval presentation belongs to another reviewer context." }],
      structuredContent: { status: "rejected" as const, approvalId, reason: "unauthorized" as const },
      isError: true as const,
    };
  }
  const pending = config.policyEngine.getPendingApprovals().find((candidate) => candidate.id === approvalId);
  const durable = config.approvalRequests.get(approvalId);
  const approvalOwnerContextId = pending?.ownerContextId ?? durable?.ownerContextId;
  if (approvalOwnedByAnotherContext(config, authority, approvalOwnerContextId)) {
    return {
      content: [{ type: "text" as const, text: "Forbidden: approval belongs to another conversation." }],
      structuredContent: { status: "rejected" as const, approvalId, reason: "unauthorized" as const },
      isError: true as const,
    };
  }
  const result = config.approvalRequests.reportPresentation({
    approvalId,
    workspaceSessionId: workspaceId,
    reviewerContextId,
    uiGeneration,
    deliveryCorrelationId,
  });
  if (!result.ok) {
    return {
      content: [{ type: "text" as const, text: result.message }],
      structuredContent: {
        status: "rejected" as const,
        approvalId,
        reason: result.reason,
        ...(result.presentation ? { presentation: approvalPresentationProjection(config, approvalId) } : {}),
      },
      isError: true as const,
    };
  }
  return {
    content: [{ type: "text" as const, text: `Approval ${approvalId} presentation recorded.` }],
    structuredContent: {
      status: "presented" as const,
      approvalId,
      presentation: approvalPresentationProjection(config, approvalId),
    },
  };
}

export function acknowledgeApprovalPresentationAuthority(
  config: PolicyToolConfig,
  input: {
    approvalId: string;
    workspaceId: string;
    reviewerContextId: string;
    uiGeneration: string;
    deliveryCorrelationId: string;
    presentationCorrelationId: string;
  },
) {
  const { approvalId, workspaceId, reviewerContextId, uiGeneration, deliveryCorrelationId, presentationCorrelationId } = input;
  if (!isReviewer(config.principalRole)) {
    return {
      content: [{ type: "text" as const, text: "Forbidden: acknowledge_approval_presentation requires reviewer authority." }],
      isError: true as const,
    };
  }
  const authority = resolvePolicyReviewerAuthority(config);
  if (authority.kind === "none") return authorityErrorResponse(authority);
  if (!config.approvalRequests) {
    return {
      content: [{ type: "text" as const, text: "Approval presentation storage is unavailable." }],
      isError: true as const,
    };
  }
  const pending = config.policyEngine.getPendingApprovals().find((candidate) => candidate.id === approvalId);
  const durable = config.approvalRequests.get(approvalId);
  const knownApproval = pending ?? durable;
  if (!knownApproval) {
    const result = config.approvalRequests.acknowledgePresentation({
      approvalId,
      workspaceSessionId: workspaceId,
      reviewerContextId,
      uiGeneration,
      deliveryCorrelationId,
      presentationCorrelationId,
    });
    return {
      content: [{ type: "text" as const, text: result.ok ? "Approval acknowledged." : result.message }],
      structuredContent: {
        status: result.ok ? "acknowledged" as const : "rejected" as const,
        approvalId,
        ...(!result.ok ? { reason: result.reason } : {}),
      },
      isError: !result.ok,
    };
  }
  const expectedReviewerContextId = reviewerPresentationContextId(config, authority);
  if (!expectedReviewerContextId || reviewerContextId !== expectedReviewerContextId) {
    config.approvalRequests.recordPresentationAttempt(approvalId, "unauthorized");
    return {
      content: [{ type: "text" as const, text: "Forbidden: approval presentation belongs to another reviewer context." }],
      structuredContent: { status: "rejected" as const, approvalId, reason: "unauthorized" as const },
      isError: true as const,
    };
  }
  const approvalOwnerContextId = pending?.ownerContextId ?? durable?.ownerContextId;
  if (approvalOwnedByAnotherContext(config, authority, approvalOwnerContextId)) {
    config.approvalRequests.recordPresentationAttempt(approvalId, "unauthorized");
    return {
      content: [{ type: "text" as const, text: "Forbidden: approval belongs to another conversation." }],
      structuredContent: { status: "rejected" as const, approvalId, reason: "unauthorized" as const },
      isError: true as const,
    };
  }
  const result = config.approvalRequests.acknowledgePresentation({
    approvalId,
    workspaceSessionId: workspaceId,
    reviewerContextId,
    uiGeneration,
    deliveryCorrelationId,
    presentationCorrelationId,
  });
  if (!result.ok) {
    return {
      content: [{ type: "text" as const, text: result.message }],
      structuredContent: {
        status: "rejected" as const,
        approvalId,
        reason: result.reason,
        ...(result.presentation ? { presentation: approvalPresentationProjection(config, approvalId) } : {}),
      },
      isError: true as const,
    };
  }
  return {
    content: [{ type: "text" as const, text: `Approval ${approvalId} presentation acknowledged.` }],
    structuredContent: {
      status: "acknowledged" as const,
      approvalId,
      presentation: approvalPresentationProjection(config, approvalId),
    },
  };
}
