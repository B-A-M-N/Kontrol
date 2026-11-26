/**
 * Discriminated `ReviewRouteSpec` — encodes the legal review-route topology
 * structurally and enforces all cross-field invariants in one normalization
 * boundary before durable materialization.
 */
import type {
  WebUiConversationMode,
  WebUiProviderId,
} from "../webui-projects/types.js";
import { createDefaultWebUiProviderRegistry } from "../review-browser/provider-registry.js";
import type { WebUiProviderRegistry } from "../review-browser/provider-driver.js";
import {
  deriveInvocationMode,
  isExternalReviewerTransport,
  type ExternalReviewerTransport,
  type ReviewerInvocationMode,
} from "../reviewer-invocation/types.js";
import { isActionableReviewerContext } from "./defaults.js";

export interface VerifiedProjectBindingRef {
  id: string;
  revision: number;
  provider: WebUiProviderId;
  browserProfileId: string;
  workspaceProjectId?: string;
  contextPolicyVersion?: number;
  contextPolicySha256?: string;
}

export type NativeReviewPurpose = "review_loop" | "supervisor_transport";

export type ReviewDeliveryMessageKind =
  | "review_handoff"
  | "supervisor_decision"
  | "agent_message"
  | "human_approval_notice";

/**
 * Protocol-level route-purpose authority table:
 *  - `review_loop`: review feedback, consultation, approval-notice acknowledgment.
 *  - `supervisor_transport`: semantic supervisor decision, consultation, approval-notice acknowledgment.
 *
 * A supervisor capability must NEVER authorize ordinary review feedback, and an
 * ordinary review capability must NEVER authorize a semantic supervisor decision.
 */
export function isProtocolPermittedForRoutePurpose(
  purpose: NativeReviewPurpose | string,
  messageKind: ReviewDeliveryMessageKind,
): boolean {
  if (purpose === "review_loop") {
    return (
      messageKind === "review_handoff"
      || messageKind === "agent_message"
      || messageKind === "human_approval_notice"
    );
  }
  if (purpose === "supervisor_transport") {
    return (
      messageKind === "supervisor_decision"
      || messageKind === "agent_message"
      || messageKind === "human_approval_notice"
    );
  }
  return false;
}

export type ReviewRouteSpec =
  | {
    transport: "mcp_app";
    purpose: "review_loop";
    settlementMode: "reviewer_only";
    mode: "pinned_conversation" | "isolated_review";
    ownerPrincipalId: string;
    ownerContextId: string;
    reviewerPrincipalId: string;
    reviewerContextId: string;
    maxReviewRounds: number;
    pinnedConversationId?: string;
  }
  | {
    transport: "native_cdp";
    purpose: NativeReviewPurpose;
    settlementMode: "delivery_scoped_client" | "reviewer_only";
    provider: WebUiProviderId;
    browserProfileId: string;
    mode: WebUiConversationMode;
    ownerPrincipalId: string;
    ownerContextId: string;
    maxReviewRounds: number;
    projectBinding?: VerifiedProjectBindingRef;
    pinnedTargetId?: string;
  }
  | {
    transport: "external";
    reviewerTransport: ExternalReviewerTransport;
    invocationMode: ReviewerInvocationMode;
    contextPolicy: "isolated_invocation";
    enrollmentId: string;
    purpose: NativeReviewPurpose;
    settlementMode: "reviewer_only";
    mode: "isolated_invocation";
    ownerPrincipalId: string;
    ownerContextId: string;
    maxReviewRounds: number;
  }
  | {
    transport: "manual";
    purpose: "review_loop";
    settlementMode: "reviewer_only";
    mode: "isolated_review";
    ownerPrincipalId: string;
    ownerContextId: string;
    maxReviewRounds: number;
  };

export function normalizeAndValidateReviewRouteSpec(
  spec: ReviewRouteSpec,
  providers: Pick<WebUiProviderRegistry, "getCapabilities"> = createDefaultWebUiProviderRegistry(),
): ReviewRouteSpec {
  if (!Number.isInteger(spec.maxReviewRounds) || spec.maxReviewRounds < 1 || spec.maxReviewRounds > 10) {
    throw new Error("maxReviewRounds must be an integer between 1 and 10.");
  }
  if (!spec.ownerPrincipalId.trim()) {
    throw new Error("Review route requires a non-empty ownerPrincipalId.");
  }

  if (spec.transport === "mcp_app") {
    if ((spec.purpose as string) !== "review_loop") {
      throw new Error(`mcp_app transport only supports purpose="review_loop" (got "${String(spec.purpose)}").`);
    }
    if ((spec.settlementMode as string) !== "reviewer_only") {
      throw new Error("mcp_app transport requires settlementMode='reviewer_only'.");
    }
    if (spec.mode !== "pinned_conversation" && spec.mode !== "isolated_review") {
      throw new Error(`mcp_app transport does not support mode="${String(spec.mode)}".`);
    }
    if (!spec.reviewerPrincipalId.trim()) {
      throw new Error("mcp_app_reviewer_context_required: MCP App interactive review transport requires an authenticated reviewer principal.");
    }
    if (!isActionableReviewerContext(spec.reviewerContextId)) {
      throw new Error("mcp_app_reviewer_context_required: MCP App interactive review transport requires an authenticated server-issued reviewer context.");
    }
    return {
      ...spec,
      ownerPrincipalId: spec.ownerPrincipalId.trim(),
      ownerContextId: isActionableReviewerContext(spec.ownerContextId) ? spec.ownerContextId.trim() : spec.reviewerContextId.trim(),
      reviewerPrincipalId: spec.reviewerPrincipalId.trim(),
      reviewerContextId: spec.reviewerContextId.trim(),
    };
  }

  if (spec.transport === "external") {
    if (!isExternalReviewerTransport(spec.reviewerTransport)) {
      throw new Error(`external_transport_unsupported: Unsupported external reviewer transport "${String(spec.reviewerTransport)}".`);
    }
    const expectedMode = deriveInvocationMode(spec.reviewerTransport);
    if (spec.invocationMode !== expectedMode) {
      throw new Error(
        `external_invocation_mode_mismatch: transport "${spec.reviewerTransport}" requires invocationMode "${expectedMode}" (got "${String(spec.invocationMode)}").`,
      );
    }
    if (spec.contextPolicy !== "isolated_invocation") {
      throw new Error(`external_context_policy_unsupported: External reviewer routes require contextPolicy="isolated_invocation".`);
    }
    if (!spec.enrollmentId.trim()) {
      throw new Error("external_enrollment_required: External reviewer routes require a valid enrollmentId.");
    }
    if (spec.purpose !== "review_loop" && spec.purpose !== "supervisor_transport") {
      throw new Error(`external_purpose_unsupported: External reviewer routes support purpose="review_loop" or "supervisor_transport" (got "${String(spec.purpose)}").`);
    }
    if ((spec.settlementMode as string) !== "reviewer_only") {
      throw new Error("external_settlement_mode_unsupported: External reviewer routes require settlementMode='reviewer_only'.");
    }
    return {
      ...spec,
      enrollmentId: spec.enrollmentId.trim(),
      ownerPrincipalId: spec.ownerPrincipalId.trim(),
      ownerContextId: spec.ownerContextId.trim(),
    };
  }

  if (spec.transport === "manual") {
    if ((spec.purpose as string) !== "review_loop") {
      throw new Error(`manual transport only supports purpose="review_loop" (got "${String(spec.purpose)}").`);
    }
    if ((spec.settlementMode as string) !== "reviewer_only") {
      throw new Error("manual transport requires settlementMode='reviewer_only'.");
    }
    if ((spec.mode as string) !== "isolated_review") {
      throw new Error(`manual transport only supports mode="isolated_review" (got "${String(spec.mode)}").`);
    }
    return {
      ...spec,
      ownerPrincipalId: spec.ownerPrincipalId.trim(),
      ownerContextId: spec.ownerContextId.trim(),
    };
  }

  // native_cdp
  const provider = (spec.provider?.trim().toLowerCase() || "chatgpt") as WebUiProviderId;
  const browserProfileId = spec.browserProfileId.trim();
  if (!browserProfileId) {
    throw new Error("Native CDP review delivery requires an explicitly selected browser profile.");
  }
  if (
    spec.settlementMode === "delivery_scoped_client"
    && spec.purpose !== "review_loop"
    && spec.purpose !== "supervisor_transport"
  ) {
    throw new Error("delivery_scoped_client settlement requires native_cdp delivery with review_loop or supervisor_transport purpose.");
  }
  const capabilities = providers.getCapabilities(provider);
  if (!capabilities?.supportsNativeReviewDelivery) {
    throw new Error(`WebUI provider "${provider}" does not support native_cdp review delivery; no capable browser driver is registered.`);
  }
  if (spec.mode === "pinned_conversation" && !capabilities.supportsPinnedConversationBinding) {
    throw new Error(`WebUI provider "${provider}" does not support pinned_conversation binding.`);
  }
  if (spec.mode === "persistent_session_thread" && !capabilities.supportsPersistentSessionThread) {
    throw new Error(`WebUI provider "${provider}" does not support persistent_session_thread binding.`);
  }
  if (spec.settlementMode === "delivery_scoped_client" && !capabilities.supportsDeliveryScopedClientSettlement) {
    throw new Error(`WebUI provider "${provider}" does not support delivery-scoped client settlement.`);
  }
  if (spec.mode === "persistent_project_thread" && !spec.projectBinding) {
    throw new Error("webui_project_unbound: persistent_project_thread requires a verified WebUI Project binding.");
  }
  if (spec.projectBinding) {
    if (!capabilities.supportsProjectPolicy) {
      throw new Error(`provider_project_policy_unsupported: WebUI provider "${provider}" does not support verified WebUI Project policy bindings.`);
    }
    const bindingProvider = spec.projectBinding.provider.trim().toLowerCase();
    if (bindingProvider !== provider) {
      throw new Error(`webui_provider_mismatch: route provider "${provider}" does not match Project binding provider "${bindingProvider}".`);
    }
    if (spec.projectBinding.browserProfileId !== browserProfileId) {
      throw new Error(`webui_profile_mismatch: route browserProfileId "${browserProfileId}" does not match Project binding browserProfileId "${spec.projectBinding.browserProfileId}".`);
    }
  }

  return {
    ...spec,
    provider,
    browserProfileId,
    ownerPrincipalId: spec.ownerPrincipalId.trim(),
    ownerContextId: spec.ownerContextId.trim(),
  };
}
