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

export type ExternalReviewerTransport =
  | "scheduled_pull"
  | "mcp_events"
  | "https_webhook"
  | "email_relay";

export const EXTERNAL_REVIEWER_TRANSPORTS: readonly ExternalReviewerTransport[] = [
  "scheduled_pull",
  "mcp_events",
  "https_webhook",
  "email_relay",
] as const;

export function isExternalReviewerTransport(value: unknown): value is ExternalReviewerTransport {
  return typeof value === "string" && (EXTERNAL_REVIEWER_TRANSPORTS as readonly string[]).includes(value);
}

export type ExternalReviewerGovernanceCapability =
  | "reviewer:manage_enrollment"
  | "reviewer:manage_scope"
  | "reviewer:revoke_enrollment"
  | "reviewer:rotate_credentials";

export type InvocationResource =
  | {
      kind: "review";
      handoffId: string;
      submissionId: string;
      reviewEpoch: number;
    }
  | {
      kind: "consultation";
      agentMessageId: string;
    }
  | {
      kind: "supervisor_decision";
      decisionId: string;
    }
  | {
      kind: "approval_notice";
      approvalId: string;
    };

export type InvocationResourceKind = InvocationResource["kind"];

export interface InvocationSettlementReceipt {
  invocationId: string;
  enrollmentId: string;
  enrollmentGeneration: number;
  protocol: ReviewerInvocationProtocol;
  resourceKind: InvocationResourceKind;
  resourceId: string;
  submissionId?: string;
  reviewEpoch?: number;
  routeEpoch: number;
  feedbackId?: string;
  verdict: string;
  requestFingerprint: string;
  actorKind: string;
  committedAt: string;
}

export interface InvocationInspectionReceipt {
  id: string;
  invocationId: string;
  claimGeneration: number;
  enrollmentId: string;
  enrollmentGeneration: number;
  inspectionKind: "packet" | "snapshot_file" | "submission_diff";
  packetRepresentation?: "canonical_internal" | "cloud_redacted_external";
  packetSha256?: string;
  snapshotRef?: string;
  relativePath?: string;
  omitted: boolean;
  incomplete: boolean;
  reason?: string;
  createdAt: string;
}

export type ReviewerDispatchAttemptState =
  | "reserved"
  | "dispatch_boundary_crossed"
  | "accepted"
  | "failed"
  | "uncertain";

export interface ReviewerDispatchAttempt {
  id: string;
  invocationId: string;
  attemptNumber: number;
  dispatchIdempotencyKey: string;
  transport: ReviewerTransport;
  state: ReviewerDispatchAttemptState;
  claimToken?: string;
  enrollmentGeneration?: number;
  routeEpoch?: number;
  transportConfigId?: string;
  transportConfigRevision?: string;
  credentialRefId?: string;
  credentialGeneration?: number;
  authoritySnapshotJson?: string;
  authoritySnapshotSha256?: string;
  reconciledAt?: string;
  reconciledBy?: string;
  reconciliationAction?: string;
  reconciliationNote?: string;
  externalExecutionId?: string;
  externalSessionUrl?: string;
  httpStatus?: number;
  errorCode?: string;
  errorReason?: string;
  startedAt: string;
  updatedAt: string;
}

export type ReviewerTransportConfiguration =
  | {
      kind: "scheduled_pull";
      expectedIntervalMs: number;
    }
  | {
      kind: "mcp_events";
      subscriptionPolicyId: string;
    }
  | {
      kind: "https_webhook";
      providerAdapterId: string;
      endpointRef: string;
      credentialRef: string;
    }
  | {
      /** K18-005: Slack notification installation binding (slack_notification). */
      kind: "https_webhook";
      providerAdapterId: "slack_notification";
      endpointRef: string;
      credentialRef: string;
      slackTeamId: string;
      channelId: string;
      threadTs?: string;
      triggerMode: "notification_only";
    }
  | {
      kind: "email_relay";
      deliveryProfileId: string;
      recipientRef: string;
    };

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
  allowedProjectIds?: string[];
  allowedRouteIds?: string[];
  capabilities: ReviewerCapability[];
  credentialGeneration: number;
  hasDedicatedCredential: boolean;
  transportConfigId?: string;
  generation: number;
  status: "active" | "paused" | "revoked";
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * K17-018: the three independently configurable reviewer dimensions. A Slack
 * notification may wake a ChatGPT agent that returns through the OpenAI
 * tunnel: Slack is the TRIGGER, ChatGPT is the REVIEWER PROVIDER, the tunnel
 * is the RETURN PATH. Never collapse these into one provider enum — every
 * combination must not become a new hardcoded integration.
 *
 * This contract binds the projection used by diagnostics, qualification
 * evidence, and route configuration. The trigger mechanism is the
 * transport's delivery role; the reviewer execution provider is the
 * enrollment's provider; the authenticated return path is the connector
 * identity (existing MCP ingress, OpenAI tunnel, scoped OAuth, or another
 * authorized connection).
 */
export interface ReviewerDimensionProjection {
  triggerMechanism: ReviewerTransport;
  reviewerExecutionProvider: string;
  authenticatedReturnPath: string;
}

export function projectReviewerDimensions(
  enrollment: Pick<ExternalReviewerEnrollment, "transport" | "provider" | "connectorIdentity">,
): ReviewerDimensionProjection {
  return {
    triggerMechanism: enrollment.transport,
    reviewerExecutionProvider: enrollment.provider,
    authenticatedReturnPath: enrollment.connectorIdentity,
  };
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
  resourceKind: InvocationResourceKind;
  resourceId?: string;
  resourceRevision: number;
  workSessionId: string;
  workspaceSessionId: string;
  submissionId?: string;
  reviewEpoch?: number;
  packetSha256?: string;
  inspectionManifestJson?: string;
  inspectionManifestSha256?: string;
  requiresImmutableInspectionManifest?: boolean;
  protocol: ReviewerInvocationProtocol;
  purpose: ReviewerInvocationPurpose;
  enrollmentId?: string;
  invocationMode: ReviewerInvocationMode;
  transport: ReviewerTransport;
  contextPolicy: ReviewerContextPolicy;
  state: ReviewerInvocationState;
  revision: number;
  claimGeneration: number;
  claimedByPrincipalId?: string;
  claimedByEnrollmentId?: string;
  claimedEnrollmentGeneration?: number;
  claimLeaseExpiresAt?: string;
  claimFencingToken?: string;
  maxLifetimeAt?: string;
  recoveryAttempts: number;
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
  | "approval.attention_required"
  | "reviewer.invocation.blocked"
  | "reviewer.invocation.expired"
  | "continuation.reconciliation_required"
  | "work_session.completed"
  | "work_session.cancelled";

export const SUPPORTED_REVIEWER_EVENT_TYPES: readonly ReviewerEventType[] = [
  "review.requested",
  "reviewer.consultation.requested",
  "supervisor.decision.requested",
  "approval.attention_required",
  "reviewer.invocation.blocked",
  "reviewer.invocation.expired",
  "continuation.reconciliation_required",
  "work_session.completed",
  "work_session.cancelled",
] as const;

export type ExternalWorkflowEventClassification = "action" | "lifecycle" | "exception";

export const EXTERNAL_WORKFLOW_EVENT_OUTBOX_TYPE = "reviewer.external_event.ready" as const;

/**
 * O27-002: Typed external workflow event envelope supporting both
 * invocation-bound attention/exception events and passive lifecycle
 * observations without requiring synthetic reviewer invocations.
 */
export interface ExternalWorkflowEvent {
  eventId: string;
  eventType: ReviewerEventType;
  classification: ExternalWorkflowEventClassification;
  workSessionId: string;
  workspaceSessionId: string;
  aggregateId: string;
  aggregateRevision: number;
  occurredAt: string;
  invocationId?: string;
  routeId?: string;
  routeEpoch?: number;
  enrollmentId?: string;
  protocol?: ReviewerInvocationProtocol;
  payload: Record<string, unknown>;
}

/**
 * O27-004: Authoritative workflow/route-level activation requirement,
 * independent of the selected transport installation.
 */
export type RequiredActivationMode =
  | "direct_execution"
  | "event_wake"
  | "scheduled_pickup"
  | "interactive"
  | "notification_only";

export type SubscriptionHealthState = "healthy" | "degraded" | "cooldown" | "quarantined";

export interface SubscriptionHealth {
  consecutiveFailures: number;
  lastSuccessfulDeliveryAt?: string;
  lastFailureAt?: string;
  retryEligibleAt?: string;
  quarantineReason?: string;
  health: SubscriptionHealthState;
}

export interface ReviewerEventSubscription {
  id: string;
  principalId: string;
  connectorIdentity: string;
  enrollmentId: string;
  enrollmentGeneration: number;
  logicalKey?: string;
  canonicalFilterSha256?: string;
  eventType: ReviewerEventType;
  filter: {
    workspaceIds?: string[];
    routeIds?: string[];
    protocols?: ReviewerInvocationProtocol[];
  };
  callbackUrl: string;
  signingSecretRef: string;
  callbackGeneration: number;
  revision: number;
  verifiedAt?: string;
  expiresAt: string;
  status: "pending_verification" | "active" | "expired" | "revoked";
  health: SubscriptionHealth;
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
  /** Absolute maximum lifetime for a single invocation (4h). */
  maxInvocationLifetimeMs: 4 * 60 * 60_000,
  /** Maximum cumulative claim duration before requiring escalation (2h). */
  maxCumulativeClaimMs: 2 * 60 * 60_000,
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
