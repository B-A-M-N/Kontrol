/**
 * Reviewer authority resolution, presentation-gate enforcement, and
 * scope-aware grant ownership predicates for policy tools.
 */
import type { ApprovalPresentationState } from "../approval-presentation.js";
import {
  resolveReviewerAuthority,
  reviewerAuthorityErrorText,
  type ReviewerAuthority,
  type ReviewerAuthorityReason,
} from "../mcp/reviewer-authority.js";
import type { PrincipalRole } from "../policy-enforcement.js";
import {
  genericApprovalToCard,
  liveOwner,
  policyApprovalToCard,
  type PolicyToolConfig,
} from "./types.js";

export function isReviewer(role?: PrincipalRole): boolean {
  return role === "reviewer";
}

export function ownerPrincipalId(config: PolicyToolConfig): string | undefined {
  const owner = liveOwner(config);
  if (!owner) return undefined;
  const match = /^(?:v2:)?principal:([^|]+)\|/.exec(owner);
  return match ? match[1] : undefined;
}

export function authorityErrorResponse(authority: { kind: "none"; reason: ReviewerAuthorityReason }) {
  return { content: [{ type: "text" as const, text: reviewerAuthorityErrorText(authority) }], isError: true as const };
}

export function resolvePolicyReviewerAuthority(config: PolicyToolConfig): ReviewerAuthority {
  return resolveReviewerAuthority({
    principalRole: config.principalRole,
    connectionContext: config.connectionContext,
    ownerContextId: config.ownerContextId,
    globalRecoveryAllowed: config.globalRecoveryAllowed,
  });
}

export function isGlobalRecoveryAuthority(authority: ReviewerAuthority): boolean {
  return authority.kind === "global_recovery";
}

export function reviewerOwnerContextId(config: PolicyToolConfig): string | undefined {
  const authority = resolvePolicyReviewerAuthority(config);
  return authority.kind === "none" ? undefined : authority.ownerContextId;
}

export function reviewerPresentationContextId(
  config: PolicyToolConfig,
  authority: ReviewerAuthority,
): string | undefined {
  const explicit = config.connectionContext?.reviewerContextId?.trim();
  if (explicit) return explicit;
  if (authority.kind === "stateless_scoped") return authority.reviewContextId;
  if (authority.kind === "global_recovery") return `global-recovery:${authority.principalId}`;
  if (authority.kind === "stateful") {
    return authority.ownerContextId ?? `stateful-reviewer:${authority.mcpSessionId}`;
  }
  return undefined;
}

export function presentationGateDenial(
  config: PolicyToolConfig,
  authority: ReviewerAuthority,
  approvalId: string,
  approvalWorkspaceId: string,
  presented: { workspaceId?: string; uiGeneration?: string; deliveryCorrelationId?: string; presentationCorrelationId?: string },
) {
  if (config.requireApprovalPresentation === false || !config.approvalRequests) return undefined;
  const deny = (text: string, reason: "missing" | "stale" | "unauthorized" | "unpresented") => {
    config.approvalRequests?.recordPresentationAttempt(approvalId, reason);
    return {
      content: [{ type: "text" as const, text: `Decision rejected: ${text}` }],
      structuredContent: { status: "rejected" as const, approvalId, reason },
      isError: true as const,
    };
  };
  const presentation = config.approvalRequests.getPresentation(approvalId);
  if (!presentation) return deny("the approval has no durable presentation record.", "missing");
  if (presentation.state === "expired") return deny("the approval presentation expired.", "stale");
  if (presentation.state === "presentation_unavailable") return deny("the approval could not be presented to a reviewer.", "unpresented");
  if (presentation.state !== "acknowledged") return deny(`the approval card has not been presented and acknowledged (state ${presentation.state}).`, "unpresented");
  const expectedReviewerContextId = reviewerPresentationContextId(config, authority);
  if (!expectedReviewerContextId || presentation.reviewerContextId !== expectedReviewerContextId) {
    return deny("the approval was presented to another reviewer context.", "unauthorized");
  }
  if (!presented.workspaceId || presented.workspaceId !== approvalWorkspaceId) return deny("the decision does not bind the approval's workspace.", "unauthorized");
  if (!presented.uiGeneration || presented.uiGeneration !== presentation.uiGeneration) return deny("the decision does not bind the acknowledged UI generation.", "stale");
  if (!presented.deliveryCorrelationId || presented.deliveryCorrelationId !== presentation.deliveryCorrelationId) return deny("the decision does not bind the current delivery correlation.", "stale");
  if (!presented.presentationCorrelationId || presented.presentationCorrelationId !== presentation.presentationCorrelationId) return deny("the decision does not bind the current presentation correlation.", "stale");
  return undefined;
}

export function approvalPresentationProjection(config: PolicyToolConfig, approvalId: string) {
  const authority = resolvePolicyReviewerAuthority(config);
  const reviewerContextId = authority.kind === "none"
    ? undefined
    : reviewerPresentationContextId(config, authority);
  const presentation = config.approvalRequests?.getPresentation(approvalId);
  return {
    state: (presentation?.state ?? "pending") as ApprovalPresentationState,
    ...(reviewerContextId ? { reviewerContextId } : {}),
    ...(presentation?.deliveryCorrelationId ? { deliveryCorrelationId: presentation.deliveryCorrelationId } : {}),
    ...(presentation?.deliveryRequestedAt ? { deliveryRequestedAt: presentation.deliveryRequestedAt } : {}),
    ...(presentation?.presentedAt ? { presentedAt: presentation.presentedAt } : {}),
    ...(presentation?.presentationCorrelationId ? { presentationCorrelationId: presentation.presentationCorrelationId } : {}),
    ...(presentation?.uiGeneration ? { uiGeneration: presentation.uiGeneration } : {}),
    ...(presentation?.acknowledgedAt ? { acknowledgedAt: presentation.acknowledgedAt } : {}),
    ...(presentation?.decisionCommittedAt ? { decisionCommittedAt: presentation.decisionCommittedAt } : {}),
    ...(presentation?.expiredAt ? { expiredAt: presentation.expiredAt } : {}),
    ...(presentation?.unavailableReason ? { unavailableReason: presentation.unavailableReason } : {}),
    ...(presentation?.updatedAt ? { updatedAt: presentation.updatedAt } : {}),
  };
}

export function approvalOwnedByAnotherContext(
  config: PolicyToolConfig,
  authority: ReviewerAuthority,
  approvalOwnerContextId?: string,
): boolean {
  if (!approvalOwnerContextId) return false;
  if (isGlobalRecoveryAuthority(authority)) return false;
  // K-REV-028A: the durable approval's ownerContextId is minted through
  // mcpOwnerContextId (the OWNERSHIP subject: principal-scoped for
  // authenticated principals, transport/instance-scoped for anonymous
  // traffic). The ReviewerAuthority's ownerContextId is a DECISION authority
  // composition (e.g. v2:principal:<p>|review:<correlation>) that is a
  // different string by design and was never equal to the ownership subject,
  // so comparing against it wrongly rejected the OWNER's own presentation
  // and listing views. Compare against the canonical ownership subject of
  // the presenting connection (liveOwner = mcpOwnerContextId) with the
  // authority's own ownerContextId as the narrow fallback for authority
  // kinds that carry one (work-session/enrollment ownership). Authority
  // itself continues to gate DECISIONS.
  const ownershipSubject = liveOwner(config)
    ?? (authority.kind === "stateful" || authority.kind === "external_enrollment"
      ? authority.ownerContextId
      : undefined);
  if (!ownershipSubject) return false;
  return approvalOwnerContextId !== ownershipSubject;
}

export function grantAuthorizedForAuthority(
  config: PolicyToolConfig,
  authority: ReviewerAuthority,
  grant: { principalId: string; scope: string; scopeId: string },
): boolean {
  if (authority.kind === "none") return false;
  if (isGlobalRecoveryAuthority(authority)) return true;
  const scopedOwner = authority.ownerContextId;
  if (!scopedOwner) return false;
  if (grant.principalId === scopedOwner) return true;
  if (grant.scope === "work_session") {
    return config.workSessions?.get(grant.scopeId)?.ownerContextId === scopedOwner;
  }
  return false;
}

export function listAllApprovals(config: PolicyToolConfig, workspaceId?: string) {
  const authority = resolvePolicyReviewerAuthority(config);
  const all = [
    ...config.policyEngine.getPendingApprovals(workspaceId).map(policyApprovalToCard),
    ...(config.approvalRequests?.listPending(workspaceId)
      .filter((request) => request.kind !== "tool")
      .map(genericApprovalToCard) ?? []),
  ];
  const globallyAuthorized = isGlobalRecoveryAuthority(authority);
  // K-REV-028A: compare the same OWNERSHIP subject the enforcer records on
  // approval rows (liveOwner = mcpOwnerContextId), not the decision-authority
  // composition string.
  const owner = authority.kind === "none" ? undefined : (liveOwner(config) ?? authority.ownerContextId);
  const scoped = globallyAuthorized ? all : owner ? all.filter((approval) => {
    const candidate = approval as { ownerContextId?: string };
    return candidate.ownerContextId === owner;
  }) : [];
  return scoped.map((approval) => ({
    ...approval,
    presentation: approvalPresentationProjection(config, approval.approvalId),
  }));
}
