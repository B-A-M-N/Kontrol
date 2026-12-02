/**
 * E26-002, E26-003, E26-005 & O25 §5.1 — Authoritative Event Classification,
 * 5-Stage Invocation Activation Separation, Event Coverage Matrix, and
 * 3-Surface External Host Tool Availability Comparison.
 */
import type { ReviewerProviderCapabilities } from "./providers/contracts.js";
import type { ReviewerEventType, ReviewerInvocation, ReviewerDispatchAttempt } from "./types.js";

export type WorkflowEventClass = "action" | "lifecycle" | "exception";

export interface AuthoritativeEventCoverageEntry {
  eventType: string;
  classification: WorkflowEventClass;
  wakesReviewer: boolean;
  externallySubscribable: boolean;
  sourceModule: string;
  durableOutboxEventType?: string;
  settlementOrRecoveryPath: string;
}

/**
 * E26-003: Canonical source-backed event coverage matrix for every authoritative
 * Kontrol workflow transition. Passive lifecycle events never wake reviewer
 * models; approval.attention_required is human-only.
 */
export const AUTHORITATIVE_EVENT_COVERAGE_MATRIX: readonly AuthoritativeEventCoverageEntry[] = [
  {
    eventType: "review.requested",
    classification: "action",
    wakesReviewer: true,
    externallySubscribable: true,
    sourceModule: "src/review-workflow/submission-service.ts",
    durableOutboxEventType: "reviewer.invocation.ready",
    settlementOrRecoveryPath: "claim_next_review -> get_review_packet -> submit_review_verdict",
  },
  {
    eventType: "reviewer.consultation.requested",
    classification: "action",
    wakesReviewer: true,
    externallySubscribable: true,
    sourceModule: "src/bridge/message-tools.ts",
    durableOutboxEventType: "reviewer.invocation.ready",
    settlementOrRecoveryPath: "claim_next_review -> resolve_consultation -> reply-dispatcher",
  },
  {
    eventType: "supervisor.decision.requested",
    classification: "action",
    wakesReviewer: true,
    externallySubscribable: true,
    sourceModule: "src/bridge/supervisor-tools.ts",
    durableOutboxEventType: "reviewer.invocation.ready",
    settlementOrRecoveryPath: "claim_next_review -> submit_supervisor_decision",
  },
  {
    eventType: "approval.attention_required",
    classification: "action",
    wakesReviewer: false,
    externallySubscribable: true,
    sourceModule: "src/server.ts",
    durableOutboxEventType: "reviewer.invocation.ready",
    settlementOrRecoveryPath: "human provide_policy_approval (never auto-approved by external reviewer)",
  },
  {
    eventType: "continuation.ready",
    classification: "action",
    wakesReviewer: false,
    externallySubscribable: false,
    sourceModule: "src/review-workflow/feedback-service.ts",
    durableOutboxEventType: "continuation.ready",
    settlementOrRecoveryPath: "acp-continuation dispatcher -> worker submit_for_review",
  },
  {
    eventType: "continuation.delivered",
    classification: "lifecycle",
    wakesReviewer: false,
    externallySubscribable: false,
    sourceModule: "src/bridge/acp-continuation.ts",
    settlementOrRecoveryPath: "causal ledger observation only",
  },
  {
    eventType: "continuation.reconciliation_required",
    classification: "exception",
    wakesReviewer: false,
    externallySubscribable: true,
    sourceModule: "src/bridge/acp-continuation.ts",
    settlementOrRecoveryPath: "src/bridge/handoff-reconciliation.ts exact-attempt recovery",
  },
  {
    eventType: "work_session.cancelled",
    classification: "lifecycle",
    wakesReviewer: false,
    externallySubscribable: true,
    sourceModule: "src/review-workflow/cancellation-service.ts",
    durableOutboxEventType: "work_session.cancel",
    settlementOrRecoveryPath: "remote worker cancellation confirmation -> terminal cancelled",
  },
  {
    eventType: "reviewer.replaced",
    classification: "lifecycle",
    wakesReviewer: false,
    externallySubscribable: false,
    sourceModule: "src/reviewer-invocation/replacement-materialization.ts",
    durableOutboxEventType: "reviewer.invocation.ready",
    settlementOrRecoveryPath: "fence prior enrollment/routeEpoch -> materialize replacement invocation",
  },
  {
    eventType: "reviewer.invocation.blocked",
    classification: "exception",
    wakesReviewer: false,
    externallySubscribable: true,
    sourceModule: "src/reviewer-invocation/broker.ts",
    settlementOrRecoveryPath: "operator/enrollment remediation -> re-dispatch",
  },
  {
    eventType: "reviewer.invocation.expired",
    classification: "exception",
    wakesReviewer: false,
    externallySubscribable: true,
    sourceModule: "src/reviewer-invocation/recovery.ts",
    settlementOrRecoveryPath: "watchdog expiry -> operator or re-invocation recovery",
  },
  {
    eventType: "work_session.completed",
    classification: "lifecycle",
    wakesReviewer: false,
    externallySubscribable: true,
    sourceModule: "src/review-workflow/feedback-service.ts",
    settlementOrRecoveryPath: "terminal state (approved/rejected)",
  },
] as const;

export const EXTERNAL_ACTION_EVENT_TYPES: readonly ReviewerEventType[] = [
  "review.requested",
  "reviewer.consultation.requested",
  "supervisor.decision.requested",
  "approval.attention_required",
] as const;

/**
 * E26-002 & O27-006: Strictly separated activation/execution stages derived
 * from durable operational state.
 * - An HTTP 200 at `transportAccepted` NEVER implies `providerExecutionAccepted`,
 *   `reviewerClaimed`, or `reviewerSettled`.
 * - A notification-only adapter NEVER satisfies `providerExecutionAccepted`.
 * - `manual` transport NEVER satisfies `scheduledPullAvailable`.
 * - Expired, blocked, superseded, cancelled, or settled invocations NEVER
 *   satisfy `pickupEligible` or `scheduledPullAvailable`.
 */
export interface InvocationActivationStages {
  invocationId: string;
  /** Durable invocation obligation exists in SQLite. */
  invocationCommitted: boolean;
  /** External delivery obligation exists (outbox/attempt/recipient delivery recorded). */
  eventQueued: boolean;
  /** Outbound send boundary crossed for a push/event transport. */
  eventTransmitted: boolean;
  /** Legacy alias for `invocationCommitted`. */
  eventEmitted: boolean;
  /** Scheduled-pull pickup is currently eligible (scheduled_pull transport + claimable state + unexpired). */
  scheduledPullAvailable: boolean;
  /** Invocation is currently eligible for authenticated reviewer claim/pickup. */
  pickupEligible: boolean;
  /** Outbound callback/notification endpoint returned HTTP 2xx / accepted. */
  transportAccepted: boolean;
  /** A verified directExecutionTrigger provider returned a qualifying execution receipt. */
  providerExecutionAccepted: boolean;
  /** An authenticated reviewer acquired the exact invocation claim. */
  reviewerClaimed: boolean;
  /** An authorized verdict/decision was durably committed. */
  reviewerSettled: boolean;
  externalExecutionId?: string;
}

const CLAIMABLE_INVOCATION_STATES = new Set(["pending", "dispatched", "accepted"]);

export function projectInvocationActivationStages(input: {
  invocation: ReviewerInvocation;
  attempts?: readonly ReviewerDispatchAttempt[];
  recipientDeliveriesAccepted?: number;
  recipientDeliveriesTotal?: number;
  recipientDeliveriesTransmitted?: number;
  eventQueued?: boolean;
  adapterCapabilities?: Pick<ReviewerProviderCapabilities, "directExecutionTrigger">;
  /** O26-002: Must come from authoritative readiness/promotion evidence; defaults to false. */
  providerContractVerified?: boolean;
  now?: Date;
}): InvocationActivationStages {
  const {
    invocation,
    attempts = [],
    recipientDeliveriesAccepted = 0,
    recipientDeliveriesTotal = recipientDeliveriesAccepted,
    recipientDeliveriesTransmitted = recipientDeliveriesAccepted,
    adapterCapabilities,
  } = input;
  const nowMs = (input.now ?? new Date()).getTime();
  const isPullOrManual = invocation.transport === "scheduled_pull" || invocation.transport === "manual";
  const deadlineExpired = Boolean(
    (invocation.pickupDeadlineAt && Date.parse(invocation.pickupDeadlineAt) <= nowMs)
    || (invocation.maxLifetimeAt && Date.parse(invocation.maxLifetimeAt) <= nowMs),
  );
  const pickupEligible = CLAIMABLE_INVOCATION_STATES.has(invocation.state) && !deadlineExpired;
  // O27-006: Manual transport is NOT scheduled-pull availability, and expired/blocked/
  // superseded/cancelled/settled invocations are NOT available for pickup.
  const scheduledPullAvailable = invocation.transport === "scheduled_pull" && pickupEligible;

  const invocationCommitted = Boolean(invocation.id && invocation.createdAt);
  const acceptedAttemptWithExecutionId = attempts.find((a) => a.state === "accepted" && Boolean(a.externalExecutionId));
  const hasAcceptedAttempt = attempts.some((a) => a.state === "accepted");
  const hasTransmittedAttempt = attempts.some(
    (a) => a.state === "dispatch_boundary_crossed" || a.state === "accepted" || a.state === "uncertain",
  );
  const hasHttp2xxReceipt = Boolean(
    invocation.deliveryReceipt?.httpStatus !== undefined
    && invocation.deliveryReceipt.httpStatus >= 200
    && invocation.deliveryReceipt.httpStatus < 300,
  );
  const eventQueued = Boolean(
    input.eventQueued === true
    || attempts.length > 0
    || recipientDeliveriesTotal > 0
    || invocation.dispatchedAt
    || invocation.acceptedAt,
  );
  const eventTransmitted = !isPullOrManual && Boolean(
    hasTransmittedAttempt
    || recipientDeliveriesTransmitted > 0
    || hasHttp2xxReceipt
    || invocation.dispatchedAt
    || invocation.acceptedAt,
  );
  // O26-002: Separate pull availability from outbound transport acceptance.
  const transportAccepted = !isPullOrManual && Boolean(
    hasAcceptedAttempt
    || recipientDeliveriesAccepted > 0
    || hasHttp2xxReceipt
    || invocation.acceptedAt,
  );
  const externalExecutionId =
    acceptedAttemptWithExecutionId?.externalExecutionId
    ?? invocation.deliveryReceipt?.externalExecutionId
    ?? invocation.externalExecutionId;
  // O26-002: Fail closed when adapterCapabilities or providerContractVerified is missing.
  const hasQualifyingReceipt = Boolean(acceptedAttemptWithExecutionId || (hasHttp2xxReceipt && invocation.deliveryReceipt?.externalExecutionId));
  const canConfirmExecution =
    adapterCapabilities?.directExecutionTrigger === true
    && input.providerContractVerified === true
    && hasQualifyingReceipt;
  const providerExecutionAccepted = Boolean(canConfirmExecution && externalExecutionId);
  const reviewerClaimed = Boolean(
    invocation.pickedUpAt
    || invocation.inspectingAt
    || invocation.claimedByEnrollmentId
    || invocation.claimGeneration > 0,
  );
  const reviewerSettled = Boolean(invocation.state === "settled" && invocation.settledAt);

  return {
    invocationId: invocation.id,
    invocationCommitted,
    eventQueued,
    eventTransmitted,
    eventEmitted: invocationCommitted,
    scheduledPullAvailable,
    pickupEligible,
    transportAccepted,
    providerExecutionAccepted,
    reviewerClaimed,
    reviewerSettled,
    ...(externalExecutionId ? { externalExecutionId } : {}),
  };
}

/**
 * O25 §5.1: Three-surface external host tool availability classification.
 * Never collapse server advertisement, host registration, and live invocation
 * into a single `catalogReady` boolean.
 */
export type ExternalToolAvailability =
  | "server_advertised"
  | "host_registration_unverified"
  | "host_registered"
  | "invocation_verified"
  | "registration_mismatch"
  | "host_capture_unsupported";

export interface ToolSurfaceDiagnosticEntry {
  toolName: string;
  serverAdvertised: boolean;
  hostRegistered: boolean | null;
  invocationVerified: boolean;
  availability: ExternalToolAvailability;
}

export interface ExternalHostToolSurfaceReport {
  serverCatalogCount: number;
  hostCaptureSupported: boolean;
  hostCatalogCount: number | null;
  verifiedInvocationCount: number;
  tools: ToolSurfaceDiagnosticEntry[];
}

export function compareExternalHostToolSurface(input: {
  serverTools: readonly string[];
  hostCaptureSupported: boolean;
  hostRegisteredTools?: readonly string[] | null;
  verifiedInvocations?: readonly string[];
}): ExternalHostToolSurfaceReport {
  const serverSet = new Set(input.serverTools);
  const hostSet = input.hostRegisteredTools ? new Set(input.hostRegisteredTools) : null;
  const verifiedSet = new Set(input.verifiedInvocations ?? []);
  const allNames = [...new Set([...serverSet, ...(hostSet ?? []), ...verifiedSet])].sort();

  const tools: ToolSurfaceDiagnosticEntry[] = allNames.map((toolName) => {
    const serverAdvertised = serverSet.has(toolName);
    const hostRegistered = hostSet ? hostSet.has(toolName) : null;
    const invocationVerified = verifiedSet.has(toolName);

    let availability: ExternalToolAvailability;
    if (invocationVerified && serverAdvertised) {
      availability = "invocation_verified";
    } else if (!input.hostCaptureSupported) {
      availability = serverAdvertised ? "host_capture_unsupported" : "registration_mismatch";
    } else if (hostSet === null) {
      availability = serverAdvertised ? "host_registration_unverified" : "registration_mismatch";
    } else if (serverAdvertised && hostRegistered) {
      availability = "host_registered";
    } else if (serverAdvertised && !hostRegistered) {
      availability = "registration_mismatch";
    } else {
      availability = "registration_mismatch";
    }

    return {
      toolName,
      serverAdvertised,
      hostRegistered,
      invocationVerified,
      availability,
    };
  });

  return {
    serverCatalogCount: serverSet.size,
    hostCaptureSupported: input.hostCaptureSupported,
    hostCatalogCount: hostSet ? hostSet.size : null,
    verifiedInvocationCount: verifiedSet.size,
    tools,
  };
}
