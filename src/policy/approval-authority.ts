/**
 * Server-side decision and cancellation authorities for pending policy and
 * generic approval requests.
 */
import type { ApprovalScope } from "../policy.js";
import {
  approvalOwnedByAnotherContext,
  authorityErrorResponse,
  isReviewer,
  presentationGateDenial,
  resolvePolicyReviewerAuthority,
  reviewerOwnerContextId,
} from "./reviewer-authority.js";
import { genericApprovalScope, runAtomicPersistence, type PolicyToolConfig } from "./types.js";

export function providePolicyApprovalAuthority(
  config: PolicyToolConfig,
  input: {
    approvalId: string;
    decision?: string;
    optionIndex?: number;
    scope?: ApprovalScope;
    reason?: string;
    workspaceId?: string;
    uiGeneration?: string;
    deliveryCorrelationId?: string;
    presentationCorrelationId?: string;
    /**
     * K-008: bounded duration (hours) for a workspace-scope grant. When
     * provided with a workspace-scope approve decision, the durable grant
     * carries this expiry instead of living until explicit revocation.
     * Bounded: 1..720 hours (30 days). Shell, credential, and deployment
     * keys are excluded — a bounded EDIT grant must never implicitly cover
     * broader capabilities.
     */
    grantTtlHours?: number;
  },
) {
  const {
    approvalId,
    scope,
    reason,
    workspaceId: presentedWorkspaceId,
    uiGeneration,
    deliveryCorrelationId,
    presentationCorrelationId,
    grantTtlHours,
  } = input;
  // K-008: bounded grant duration validation. Only workspace-scope grants
  // accept a TTL, and capability-broad keys are excluded — a bounded edit
  // grant must never implicitly cover shell, credentials, or deployment.
  const BOUNDED_GRANT_MAX_HOURS = 720;
  const BROAD_GRANT_KEYS = [
    "tool:bash", "tool:exec_command", "tool:write_stdin", "tool:shell",
    "credentials", "deploy", "git:push",
  ];
  if (grantTtlHours !== undefined && !Number.isFinite(grantTtlHours) || grantTtlHours !== undefined && (grantTtlHours < 1 || grantTtlHours > BOUNDED_GRANT_MAX_HOURS)) {
    return {
      content: [{ type: "text" as const, text: `grantTtlHours must be between 1 and ${BOUNDED_GRANT_MAX_HOURS}.` }],
      isError: true as const,
    };
  }
  const grantTtlApplicable = grantTtlHours !== undefined;
  if (!isReviewer(config.principalRole)) {
    return {
      content: [{ type: "text" as const, text: "Forbidden: provide_policy_approval requires reviewer authority." }],
      isError: true as const,
    };
  }
  if (config.connectionContext?.webuiAutomation === true || config.connectionContext?.authSource === "webui_reviewer_token") {
    return {
      content: [{ type: "text" as const, text: "Forbidden: automated WebUI reviewer cannot issue policy approvals." }],
      isError: true as const,
    };
  }
  const authority = resolvePolicyReviewerAuthority(config);
  if (authority.kind === "none") return authorityErrorResponse(authority);

  const pending = config.policyEngine.getPendingApprovals();
  const match = pending.find((a) => a.id === approvalId);

  let decision = input.decision;
  if (!decision && input.optionIndex !== undefined) {
    const options = match?.options ?? config.approvalRequests?.get(approvalId)?.options ?? [];
    const indexed = options[input.optionIndex - 1];
    if (!indexed) {
      return {
        content: [{ type: "text" as const, text: `Option index ${input.optionIndex} is out of range for approval ${approvalId}.` }],
        isError: true as const,
      };
    }
    decision = indexed.id;
  }
  if (!decision) {
    return {
      content: [{ type: "text" as const, text: `Approval ${approvalId} requires a decision or optionIndex.` }],
      isError: true as const,
    };
  }

  if (!match) {
    const generic = config.approvalRequests?.get(approvalId);
    if (generic?.status === "pending") {
      if (approvalOwnedByAnotherContext(config, authority, generic.ownerContextId)) {
        return { content: [{ type: "text" as const, text: "Forbidden: approval belongs to another conversation." }], isError: true as const };
      }
      const gateDenied = presentationGateDenial(config, authority, approvalId, generic.workspaceSessionId, { workspaceId: presentedWorkspaceId, uiGeneration, deliveryCorrelationId, presentationCorrelationId });
      if (gateDenied) return gateDenied;
      const option = generic.options.find((candidate) => candidate.id === decision);
      if (!option) {
        return {
          content: [{ type: "text" as const, text: `Decision "${decision}" is not one of the options for approval ${approvalId}.` }],
          isError: true as const,
        };
      }
      if (option && option.effect === "changes_requested") {
        const resolved = config.approvalRequests?.resolve(approvalId, {
          status: "denied",
          optionId: decision,
          effect: option.effect,
          reviewerId: config.principalId ?? "reviewer",
          reason: reason ?? "Changes requested",
        });
        config.eventStore.appendEvent({
          type: "approval.resolved",
          sessionId: generic.workSessionId ?? generic.workspaceSessionId,
          payload: { approvalId, kind: generic.kind, decision: "changes_requested", optionId: decision, effect: option.effect, status: resolved?.status ?? "denied", reason, ownerContextId: reviewerOwnerContextId(config) },
        });
        return {
          content: [{ type: "text" as const, text: `Decision recorded: ${decision} for approval ${approvalId}.` }],
          structuredContent: { status: "recorded", approvalId },
        };
      }
      const approve = option.effect === "approve";
      const resolved = config.approvalRequests?.resolve(approvalId, {
        status: approve ? "approved" : "denied",
        optionId: decision,
        effect: option.effect,
        scope: approve ? genericApprovalScope(option) : undefined,
        reviewerId: config.principalId ?? "reviewer",
        reason,
      });
      config.eventStore.appendEvent({
        type: "approval.resolved",
        sessionId: generic.workSessionId ?? generic.workspaceSessionId,
        payload: {
          approvalId,
          kind: generic.kind,
          decision: approve ? "approve" : "deny",
          optionId: decision,
          effect: option?.effect,
          scope: approve ? genericApprovalScope(option) : undefined,
          reviewerId: config.principalId ?? "reviewer",
          status: resolved?.status ?? (approve ? "approved" : "denied"),
          reason,
        },
      });
      return {
        content: [{ type: "text" as const, text: `Decision recorded: ${decision} for approval ${approvalId}.` }],
        structuredContent: { status: "recorded", approvalId },
      };
    }
    return {
      content: [{ type: "text" as const, text: `Approval "${approvalId}" not found.` }],
      isError: true as const,
    };
  }
  if (approvalOwnedByAnotherContext(config, authority, match.ownerContextId)) {
    return { content: [{ type: "text" as const, text: "Forbidden: approval belongs to another conversation." }], isError: true as const };
  }
  const policyGateDenied = presentationGateDenial(config, authority, approvalId, match.workspaceId, { workspaceId: presentedWorkspaceId, uiGeneration, deliveryCorrelationId, presentationCorrelationId });
  if (policyGateDenied) return policyGateDenied;
  if (decision !== "approve" && decision !== "approve_session" && decision !== "approve_workspace" && decision !== "deny") {
    return {
      content: [{ type: "text" as const, text: `Decision "${decision}" is not valid for policy approval ${approvalId}.` }],
      isError: true as const,
    };
  }
  const authorizedOptions = match.options ?? [];
  const authorizedOption = authorizedOptions.find((option) => option.id === decision);
  if (authorizedOptions.length > 0) {
    const expectedEffect = decision === "deny" ? "deny" : "approve";
    const expectedScope = decision === "approve_session"
      ? "work_session"
      : decision === "approve_workspace"
        ? "workspace"
        : "once";
    if (!authorizedOption
      || (authorizedOption.effect ?? expectedEffect) !== expectedEffect
      || (authorizedOption.scope ?? expectedScope) !== expectedScope) {
      return {
        content: [{ type: "text" as const, text: `Decision "${decision}" is not one of the server-authorized options for approval ${approvalId}.` }],
        isError: true as const,
      };
    }
  } else if (decision === "approve_workspace" || decision === "approve_session") {
    return {
      content: [{ type: "text" as const, text: `Decision "${decision}" requires authoritative option metadata; legacy optionless approvals permit only one-shot "approve" or "deny".` }],
      isError: true as const,
    };
  }
  if ((decision === "approve_session" || scope === "work_session") && !match.workSessionId) {
    return {
      content: [{ type: "text" as const, text: "This approval has no work session; approve once or choose a workspace grant explicitly." }],
      isError: true as const,
    };
  }
  if (match.workSessionId && (decision === "approve_session" || scope === "work_session") && config.workSessions) {
    const sessionWorkspace = config.workSessions.get(match.workSessionId)?.workspaceSessionId;
    if (sessionWorkspace === undefined || sessionWorkspace !== match.workspaceId) {
      return {
        content: [{ type: "text" as const, text: "This approval's work session does not belong to its workspace; the work-session decision is not available." }],
        isError: true as const,
      };
    }
  }
  const approvalScope: ApprovalScope = authorizedOption?.scope
    ?? (decision === "approve_session"
      ? "work_session"
      : decision === "approve_workspace"
        ? "workspace"
        : "once");
  if (approvalScope === "workspace" && /^(?:transport|ephemeral-workspace):/.test(match.principalId)) {
    return {
      content: [{ type: "text" as const, text: "A durable workspace grant requires a stable authenticated principal. This request is transport-scoped; approve it once or authenticate with a stable principal." }],
      isError: true as const,
    };
  }
  // K-008: a bounded TTL applies only to workspace-scope approvals, and is
  // refused for capability-broad keys — shell, credentials, deployment keep
  // requiring explicit reviewer action without an expiry.
  if (grantTtlApplicable && approvalScope !== "workspace") {
    return {
      content: [{ type: "text" as const, text: "grantTtlHours applies only to workspace-scope approvals." }],
      isError: true as const,
    };
  }
  const boundedGrantKey = grantTtlApplicable ? match.approvalKey : undefined;
  if (boundedGrantKey
    && BROAD_GRANT_KEYS.some((key) => boundedGrantKey === key || boundedGrantKey.startsWith(`${key}:`))) {
    return {
      content: [{ type: "text" as const, text: `A bounded grant is not available for ${boundedGrantKey}: broad capabilities require explicit reviewer revocation, not an expiry.` }],
      isError: true as const,
    };
  }

  runAtomicPersistence(config, () => {
    if (decision !== "deny" && match.approvalKey) {
      config.policyEngine.recordApproval(
        match.principalId,
        match.approvalKey,
        approvalScope,
        { workspaceId: match.workspaceId, workSessionId: match.workSessionId },
        "reviewer",
        grantTtlApplicable ? grantTtlHours : undefined,
      );
    }
    config.policyEngine.resolvePending(
      approvalId,
      decision === "deny" ? "denied" : "approved",
      reason,
      { scope: approvalScope, optionId: decision },
    );
    config.eventStore.appendEvent({
      type: "policy.approval.provided",
      sessionId: match.workSessionId ?? match.workspaceId,
      payload: {
        approvalId,
        decision: decision === "deny" ? "deny" : "approve",
        optionId: decision,
        authorizedOptionScope: authorizedOption?.scope,
        authorizedOptionEffect: authorizedOption?.effect,
        scope: approvalScope,
        reason,
        ownerContextId: reviewerOwnerContextId(config),
      },
    });
    // K-005 direct-operation continuation signal: approval committed. A
    // cooperating MCP host may auto-resume the original operation with
    // approvalResumeId; non-cooperating hosts surface the resume instruction
    // from the durable card. Emission only — never simulated wake-up.
    config.eventStore.appendEvent({
      type: "policy.approval_decision_committed",
      sessionId: match.workSessionId ?? match.workspaceId,
      payload: {
        approvalId,
        decision: decision === "deny" ? "deny" : "approve",
        scope: approvalScope,
        origin: match.origin ?? "direct_mcp",
        workspaceId: match.workspaceId,
        ...(match.workSessionId ? { workSessionId: match.workSessionId } : {}),
        resumeArgument: "approvalResumeId",
        committedAt: new Date().toISOString(),
      },
    });
  });

  return {
    content: [{ type: "text" as const, text: `Decision recorded: ${decision} for approval ${approvalId}.` }],
    structuredContent: { status: "recorded", approvalId },
  };
}

export function cancelPolicyApprovalAuthority(
  config: PolicyToolConfig,
  input: {
    approvalId: string;
    reason?: string;
    workspaceId?: string;
    uiGeneration?: string;
    deliveryCorrelationId?: string;
    presentationCorrelationId?: string;
  },
) {
  const {
    approvalId,
    reason,
    workspaceId: presentedWorkspaceId,
    uiGeneration,
    deliveryCorrelationId,
    presentationCorrelationId,
  } = input;
  if (!isReviewer(config.principalRole)) {
    return {
      content: [{ type: "text" as const, text: "Forbidden: cancelling an approval requires reviewer authority." }],
      isError: true as const,
    };
  }
  if (config.connectionContext?.webuiAutomation === true || config.connectionContext?.authSource === "webui_reviewer_token") {
    return {
      content: [{ type: "text" as const, text: "Forbidden: automated WebUI reviewer cannot cancel policy approvals." }],
      isError: true as const,
    };
  }
  const authority = resolvePolicyReviewerAuthority(config);
  if (authority.kind === "none") return authorityErrorResponse(authority);

  const pending = config.policyEngine.getPendingApprovals();
  const match = pending.find((a) => a.id === approvalId);
  if (!match) {
    const generic = config.approvalRequests?.get(approvalId);
    if (generic?.status === "pending") {
      if (approvalOwnedByAnotherContext(config, authority, generic.ownerContextId)) {
        return { content: [{ type: "text" as const, text: "Forbidden: approval belongs to another conversation." }], isError: true as const };
      }
      const gateDenied = presentationGateDenial(config, authority, approvalId, generic.workspaceSessionId, {
        workspaceId: presentedWorkspaceId,
        uiGeneration,
        deliveryCorrelationId,
        presentationCorrelationId,
      });
      if (gateDenied) return gateDenied;
      runAtomicPersistence(config, () => {
        config.approvalRequests?.resolve(approvalId, {
          status: "cancelled",
          reviewerId: config.principalId ?? "reviewer",
          reason: reason ?? "Cancelled by reviewer",
        });
        config.eventStore.appendEvent({
          type: "approval.cancelled",
          sessionId: generic.workSessionId ?? generic.workspaceSessionId,
          payload: {
            approvalId,
            kind: generic.kind,
            decision: "cancel",
            status: "cancelled",
            optionId: null,
            effect: null,
            reviewerId: config.principalId ?? "reviewer",
            reason: reason ?? "Cancelled by reviewer",
            ownerContextId: reviewerOwnerContextId(config),
          },
        });
      });
      return {
        content: [{ type: "text" as const, text: `Approval ${approvalId} cancelled.` }],
        structuredContent: { status: "cancelled", approvalId },
      };
    }
    return {
      content: [{ type: "text" as const, text: `Approval "${approvalId}" not found.` }],
      isError: true as const,
    };
  }

  if (approvalOwnedByAnotherContext(config, authority, match.ownerContextId)) {
    return { content: [{ type: "text" as const, text: "Forbidden: approval belongs to another conversation." }], isError: true as const };
  }
  const policyGateDenied = presentationGateDenial(config, authority, approvalId, match.workspaceId, {
    workspaceId: presentedWorkspaceId,
    uiGeneration,
    deliveryCorrelationId,
    presentationCorrelationId,
  });
  if (policyGateDenied) return policyGateDenied;

  runAtomicPersistence(config, () => {
    config.policyEngine.resolvePending(
      approvalId,
      "cancelled",
      reason ?? "Cancelled by reviewer",
    );
    config.eventStore.appendEvent({
      type: "policy.approval.cancelled",
      sessionId: match.workSessionId ?? match.workspaceId,
      payload: {
        approvalId,
        decision: "cancel",
        status: "cancelled",
        optionId: null,
        effect: null,
        reason: reason ?? "Cancelled by reviewer",
        ownerContextId: reviewerOwnerContextId(config),
      },
    });
  });

  return {
    content: [{ type: "text" as const, text: `Approval ${approvalId} cancelled.` }],
    structuredContent: { status: "cancelled", approvalId },
  };
}
