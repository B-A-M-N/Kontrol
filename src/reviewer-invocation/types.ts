/**
 * Transport-independent external reviewer invocation types (K-WAKE-001..005, K-WAKE-015).
 *
 * Separates invocation mechanism (`ReviewerInvocationMode`), transport
 * implementation (`ReviewerTransport`), and conversation policy
 * (`ReviewerContextPolicy`) while preserving full backward compatibility with
 * legacy `ReviewDeliveryTransport` (`mcp_app | native_cdp | manual`).
 */
import type { ReviewDeliveryTransport, ReviewRouteMode } from "../review-handoff/route-store.js";

export type ReviewerInvocationMode =
  | "interactive"
  | "scheduled_pull"
  | "event_push"
  | "manual";

export type ReviewerTransport =
  | "mcp_app"
  | "native_cdp"
  | "mcp_events"
  | "https_webhook"
  | "email_relay"
  | "scheduled_pull"
  | "manual";

export type ReviewerContextPolicy =
  | "persistent_thread"
  | "isolated_invocation";

export type ReviewerInvocationProtocol =
  | "kontrol.review-browser-prompt.v1"
  | "kontrol.webui-agent-message.v1"
  | "kontrol.webui-supervisor-decision.v1"
  | "kontrol.human-approval-notice.v1";

export type ReviewerInvocationPurpose =
  | "review_loop"
  | "supervisor_transport"
  | "consultation"
  | "human_approval_notice";

export type ReviewerInvocationState =
  | "pending"
  | "dispatched"
  | "accepted"
  | "picked_up"
  | "inspecting"
  | "settled"
  | "expired"
  | "blocked_auth"
  | "blocked_confirmation"
  | "blocked_quota"
  | "uncertain"
  | "superseded"
  | "cancelled";

export type ReviewerCapability =
  | "claim_review"
  | "inspect_snapshot"
  | "submit_verdict"
  | "resolve_consultation"
  | "submit_supervisor_decision"
  | "acknowledge_approval_notice"
  | "subscribe_events";

export const ALL_REVIEWER_CAPABILITIES: readonly ReviewerCapability[] = [
  "claim_review",
  "inspect_snapshot",
  "submit_verdict",
  "resolve_consultation",
  "submit_supervisor_decision",
  "acknowledge_approval_notice",
  "subscribe_events",
] as const;

export const DEFAULT_REVIEWER_CAPABILITIES: readonly ReviewerCapability[] = [
  "claim_review",
  "inspect_snapshot",
  "submit_verdict",
] as const;

export interface ExternalReviewerEnrollment {
  id: string;
  ownerPrincipalId: string;
  reviewerPrincipalId: string;
  connectorIdentity: string;
  provider: string;
  invocationMode: ReviewerInvocationMode;
  transport: ReviewerTransport;
  contextPolicy: ReviewerContextPolicy;
  allowedWorkspaceIds: string[];
  allowedRouteIds?: string[];
  capabilities: ReviewerCapability[];
  generation: number;
  status: "active" | "paused" | "revoked";
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewerInvocationDeliveryReceipt {
  transport: ReviewerTransport;
  attemptedAt: string;
  httpStatus?: number;
  externalExecutionId?: string;
  externalSessionUrl?: string;
  deliveryId?: string;
  detail?: string;
}

export interface ReviewerInvocation {
  id: string;
  routeId: string;
  routeEpoch: number;
  handoffId?: string;
  workSessionId: string;
  workspaceSessionId: string;
  submissionId?: string;
  reviewEpoch?: number;
  packetSha256?: string;
  protocol: ReviewerInvocationProtocol;
  purpose: ReviewerInvocationPurpose;
  enrollmentId?: string;
  invocationMode: ReviewerInvocationMode;
  transport: ReviewerTransport;
  contextPolicy: ReviewerContextPolicy;
  state: ReviewerInvocationState;
  revision: number;
  claimedByPrincipalId?: string;
  claimedByEnrollmentId?: string;
  claimLeaseExpiresAt?: string;
  claimFencingToken?: string;
  externalExecutionId?: string;
  externalSessionUrl?: string;
  deliveryReceipt?: ReviewerInvocationDeliveryReceipt;
  blockerCode?: string;
  blockerReason?: string;
  dispatchedAt?: string;
  acceptedAt?: string;
  pickedUpAt?: string;
  inspectingAt?: string;
  settledAt?: string;
  pickupDeadlineAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type ReviewerEventType =
  | "review.requested"
  | "reviewer.consultation.requested"
  | "supervisor.decision.requested"
  | "approval.attention_required";

export const SUPPORTED_REVIEWER_EVENT_TYPES: readonly ReviewerEventType[] = [
  "review.requested",
  "reviewer.consultation.requested",
  "supervisor.decision.requested",
  "approval.attention_required",
] as const;

export interface ReviewerEventSubscription {
  id: string;
  principalId: string;
  connectorIdentity: string;
  enrollmentId: string;
  eventType: ReviewerEventType;
  filter: {
    workspaceIds?: string[];
    routeIds?: string[];
    protocols?: ReviewerInvocationProtocol[];
  };
  callbackUrl: string;
  signingSecretRef: string;
  verifiedAt?: string;
  expiresAt: string;
  status: "active" | "expired" | "revoked";
  createdAt: string;
  updatedAt: string;
}

export const WATCHDOG_DEFAULTS = {
  /** Event accepted but not picked up by external reviewer. */
  eventPickupDeadlineMs: 5 * 60_000,
  /** Default scheduled pull deadline (2x hourly interval = 2h). */
  scheduledPickupDeadlineMs: 2 * 60 * 60_000,
  /** Claimed review lease without progress. */
  claimLeaseMs: 15 * 60_000,
} as const;

export function deriveInvocationMode(transport: ReviewerTransport): ReviewerInvocationMode {
  switch (transport) {
    case "mcp_app":
      return "interactive";
    case "scheduled_pull":
      return "scheduled_pull";
    case "mcp_events":
    case "https_webhook":
    case "email_relay":
    case "native_cdp":
      return "event_push";
    case "manual":
      return "manual";
  }
}

export function deriveContextPolicyFromRouteMode(mode: ReviewRouteMode): ReviewerContextPolicy {
  switch (mode) {
    case "persistent_session_thread":
    case "persistent_project_thread":
    case "pinned_conversation":
      return "persistent_thread";
    case "isolated_review":
    case "isolated_invocation":
      return "isolated_invocation";
  }
}

export function normalizeLegacyDeliveryTransport(transport: ReviewerTransport): ReviewDeliveryTransport {
  if (transport === "mcp_app" || transport === "native_cdp" || transport === "manual") {
    return transport;
  }
  return "manual";
}

export function eventTypeForProtocol(protocol: ReviewerInvocationProtocol): ReviewerEventType {
  switch (protocol) {
    case "kontrol.review-browser-prompt.v1":
      return "review.requested";
    case "kontrol.webui-agent-message.v1":
      return "reviewer.consultation.requested";
    case "kontrol.webui-supervisor-decision.v1":
      return "supervisor.decision.requested";
    case "kontrol.human-approval-notice.v1":
      return "approval.attention_required";
  }
}
