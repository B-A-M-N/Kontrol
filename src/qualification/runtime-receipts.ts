import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { AppDatabase, SqliteDatabase } from "../db/client.js";
import { runtimeQualificationReceipts } from "../db/schema.js";
import { resolveExternalReviewerQualificationSubject } from "./runtime-qualification.js";
import {
  ExternalExecutionObservationStore,
  QualificationEvidenceError,
  verifyExternalReviewerRoundTripEvidenceInDb,
  type ExternalExecutionEvidenceStage,
  type ExternalExecutionObservation,
  type ExternalExecutionObservationKind,
  type ExternalReviewerRoundTripVerificationResult,
  type QualifiedWorkerExecutionIdentity,
  type SqliteQueryLike,
} from "./external-reviewer-evidence.js";

export {
  ExternalExecutionObservationStore,
  QualificationEvidenceError,
  verifyExternalReviewerRoundTripEvidenceInDb,
  type ExternalExecutionEvidenceStage,
  type ExternalExecutionObservation,
  type ExternalExecutionObservationKind,
  type ExternalReviewerRoundTripVerificationResult,
  type QualifiedWorkerExecutionIdentity,
};

export const QUALIFICATION_KINDS = [
  "webui_round_trip",
  "persistent_review_loop",
  "external_reviewer_round_trip",
  "workspace_app_human_control",
  "reviewed_task_real_agent",
  "worker_cancellation",
  "worker_handoff",
  "agent_message_round_trip",
  "native_surface_round_trip",
  "multi_participant_federation",
] as const;
export type QualificationKind = (typeof QUALIFICATION_KINDS)[number];

const SECRET_KEY = /(api_?key|token|secret|password|authorization|cookie|credential|access_key)/i;

/** Receipt evidence is inspector-friendly JSON. Credential-shaped keys are
 * removed recursively before hashing or persisting anything. */
export function redactEvidence(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactEvidence);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) ? "[redacted]" : redactEvidence(child);
    }
    return out;
  }
  return value;
}

/** Recursively sort object keys so evidence hashing is deterministic regardless
 * of property insertion order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function canonicalEvidenceSha256(evidence: unknown): string {
  return createHash("sha256").update(canonicalJson(redactEvidence(evidence))).digest("hex");
}

export const QUALIFICATION_ASSURANCE_CLASSES = [
  "live_server_issued",
  "strict_import",
  "legacy_import",
  "test_fixture",
] as const;
export type QualificationAssuranceClass = (typeof QUALIFICATION_ASSURANCE_CLASSES)[number];

export const OPERATIONAL_ASSURANCE_CLASSES: ReadonlySet<QualificationAssuranceClass> = new Set([
  "live_server_issued",
  "strict_import",
]);

export const CURRENT_QUALIFICATION_CONTRACT_VERSION = 2;

const HEX_SHA256_RE = /^[a-f0-9]{64}$/i;

/** Per-kind evidence validation so invalid, synthetic, or non-human authority
 * evidence can never be recorded as a passing operational qualification receipt. */
export function validateQualificationReceiptEvidence(
  kind: QualificationKind,
  evidence: Record<string, unknown>,
  status: "passed" | "failed",
  options?: { strict?: boolean },
): void {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
    throw new Error("receipt evidence must be a JSON object");
  }
  if (status !== "passed") return;

  if (kind === "workspace_app_human_control") {
    if (evidence.webuiAutomation === true || evidence.authSource === "webui_reviewer_token") {
      throw new Error(
        "workspace_app_human_control receipt cannot use webuiAutomation or webui_reviewer_token; real human reviewer authority is required",
      );
    }
    // K18-019: the receipt may qualify EITHER the generic human
    // authorization lifecycle (presentationSurface: any supported
    // path — workspace_app, owner CLI fallback, native provider
    // approval interface) OR the Workspace App surface specifically.
    // The strict Workspace App lifecycle proof applies only when the
    // evidence claims that surface.
    const presentationSurface = typeof evidence.presentationSurface === "string"
      ? evidence.presentationSurface.trim().toLowerCase()
      : "workspace_app";
    for (const phase of ["approveOnce", "deny"]) {
      const entry = evidence[phase] as Record<string, unknown> | undefined;
      if (entry && (entry.webuiAutomation === true || entry.authSource === "webui_reviewer_token")) {
        throw new Error(
          `workspace_app_human_control ${phase} phase cannot use webuiAutomation or webui_reviewer_token`,
        );
      }
      if (options?.strict) {
        if (!entry || entry.operationConsequenceVerified !== true) {
          throw new Error(`workspace_app_human_control ${phase} phase must verify operationConsequenceVerified=true`);
        }
        if (typeof entry.decisionCommittedAt !== "string" || entry.decisionCommittedAt.trim().length === 0) {
          throw new Error(`workspace_app_human_control ${phase} phase must record decisionCommittedAt`);
        }
        if (presentationSurface === "workspace_app"
          && (entry.sawPresented !== true || entry.sawAcknowledged !== true)) {
          throw new Error(
            `workspace_app_human_control ${phase} phase must prove Workspace App presentation lifecycle (sawPresented=true, sawAcknowledged=true)`,
          );
        }
        if (presentationSurface !== "workspace_app"
          && (typeof entry.presentationSurface !== "string" || entry.presentationSurface.trim().length === 0)) {
          throw new Error(`workspace_app_human_control ${phase} phase must name its presentationSurface when not workspace_app`);
        }
      }
    }
    return;
  }

  if (!options?.strict) return;

  if (kind === "reviewed_task_real_agent") {
    if (typeof evidence.firstSubmissionId !== "string" || typeof evidence.secondSubmissionId !== "string"
      || evidence.firstSubmissionId === evidence.secondSubmissionId) {
      throw new Error("reviewed_task_real_agent requires two distinct submission IDs");
    }
    const verdicts = Array.isArray(evidence.reviewVerdicts) ? evidence.reviewVerdicts : [];
    const changesIdx = verdicts.indexOf("changes_requested");
    const approveIdx = verdicts.lastIndexOf("approve");
    if (changesIdx < 0 || approveIdx < 0 || changesIdx >= approveIdx) {
      throw new Error("reviewed_task_real_agent requires ordered changes_requested followed by approve verdicts");
    }
    if (typeof evidence.executionIdentitySha256 !== "string" || !HEX_SHA256_RE.test(evidence.executionIdentitySha256)) {
      throw new Error("reviewed_task_real_agent requires a valid 64-char executionIdentitySha256");
    }
    if (evidence.identitySource !== "dispatch_attempt") {
      throw new Error("reviewed_task_real_agent requires identitySource='dispatch_attempt'");
    }
    const idSource = typeof evidence.executionIdentitySource === "string" ? evidence.executionIdentitySource : undefined;
    if (!idSource || !["peer_acceptance", "peer_replay", "registry_snapshot"].includes(idSource)) {
      throw new Error("reviewed_task_real_agent requires valid executionIdentitySource");
    }
    if (evidence.adapter === "hermes-native" && idSource === "registry_snapshot") {
      throw new Error("reviewed_task_real_agent for hermes-native requires peer-attested executionIdentitySource (not registry_snapshot)");
    }
    const fixture = evidence.fixtureVerification as Record<string, unknown> | undefined;
    if (fixture?.passed !== true) {
      throw new Error("reviewed_task_real_agent requires fixtureVerification.passed=true");
    }
    if (evidence.webuiSupervised === true) {
      if (evidence.authenticatedSettlement !== true) {
        throw new Error("browser-supervised reviewed_task_real_agent requires authenticatedSettlement=true");
      }
      for (const field of [
        "firstSettlementCommitId",
        "secondSettlementCommitId",
        "firstDeliveryId",
        "secondDeliveryId",
        "authenticatedSettlementPrincipalId",
      ]) {
        if (typeof evidence[field] !== "string" || !(evidence[field] as string).trim()) {
          throw new Error(`browser-supervised reviewed_task_real_agent requires non-empty ${field}`);
        }
      }
      if (evidence.firstSettlementCommitId === evidence.secondSettlementCommitId) {
        throw new Error("browser-supervised reviewed_task_real_agent requires two distinct settlement commit IDs");
      }
      if (evidence.firstDeliveryId === evidence.secondDeliveryId) {
        throw new Error("browser-supervised reviewed_task_real_agent requires two distinct browser delivery IDs");
      }
      if (evidence.settlementMode !== "delivery_scoped_client" && evidence.settlementMode !== "reviewer_only") {
        throw new Error("browser-supervised reviewed_task_real_agent requires settlementMode ('delivery_scoped_client' or 'reviewer_only')");
      }
    }
  } else if (kind === "worker_cancellation") {
    const states = Array.isArray(evidence.observedStates) ? evidence.observedStates : [];
    if (!states.includes("in_progress") || !states.includes("cancelled")) {
      throw new Error("worker_cancellation requires observed in_progress and cancelled states");
    }
    if (evidence.leaseReleased !== true) {
      throw new Error("worker_cancellation requires leaseReleased=true");
    }
    if (evidence.remoteTerminationConfirmed !== true || evidence.staleAttemptRejected !== true) {
      throw new Error("worker_cancellation requires remoteTerminationConfirmed=true and staleAttemptRejected=true");
    }
    if (typeof evidence.executionIdentitySha256 !== "string" || !HEX_SHA256_RE.test(evidence.executionIdentitySha256)) {
      throw new Error("worker_cancellation requires a valid 64-char executionIdentitySha256");
    }
  } else if (kind === "worker_handoff") {
    if (typeof evidence.sourceAgentId !== "string" || typeof evidence.destinationAgentId !== "string"
      || evidence.sourceAgentId === evidence.destinationAgentId) {
      throw new Error("worker_handoff requires distinct sourceAgentId and destinationAgentId");
    }
    if (evidence.committed !== true) {
      throw new Error("worker_handoff requires committed=true");
    }
    if (typeof evidence.sourceExecutionIdentitySha256 !== "string" || !HEX_SHA256_RE.test(evidence.sourceExecutionIdentitySha256)
      || typeof evidence.destinationExecutionIdentitySha256 !== "string" || !HEX_SHA256_RE.test(evidence.destinationExecutionIdentitySha256)) {
      throw new Error("worker_handoff requires verified sourceExecutionIdentitySha256 and destinationExecutionIdentitySha256");
    }
    if (evidence.contextPacketShaVerified !== true || evidence.staleSourceRejected !== true) {
      throw new Error("worker_handoff requires contextPacketShaVerified=true and staleSourceRejected=true");
    }
    if (typeof evidence.destinationSubmissionId !== "string" || evidence.destinationSubmissionId.trim().length === 0) {
      throw new Error("worker_handoff requires destinationSubmissionId produced by destination execution");
    }
  } else if (kind === "agent_message_round_trip") {
    if (typeof evidence.messageId !== "string" || typeof evidence.replyId !== "string" || evidence.replyAcknowledged !== true) {
      throw new Error("agent_message_round_trip requires messageId, replyId, and replyAcknowledged=true");
    }
    const committedRaw = typeof evidence.replyCommittedAt === "string"
      ? evidence.replyCommittedAt
      : typeof evidence.replyDeliveredAt === "string"
        ? evidence.replyDeliveredAt
        : undefined;
    const postedMs = typeof evidence.postedAt === "string" ? Date.parse(evidence.postedAt) : NaN;
    const committedMs = typeof committedRaw === "string" ? Date.parse(committedRaw) : NaN;
    const ackedMs = typeof evidence.acknowledgedAt === "string" ? Date.parse(evidence.acknowledgedAt) : NaN;
    if (!Number.isFinite(postedMs) || !Number.isFinite(committedMs) || !Number.isFinite(ackedMs)
      || postedMs > committedMs || committedMs > ackedMs) {
      throw new Error("agent_message_round_trip requires monotonic postedAt <= replyCommittedAt <= acknowledgedAt timestamps");
    }
    const ackRunId = typeof evidence.acknowledgedRunId === "string" ? evidence.acknowledgedRunId.trim() : "";
    const ackAttempt = typeof evidence.acknowledgedAttempt === "number" ? evidence.acknowledgedAttempt : NaN;
    if (!ackRunId || !Number.isInteger(ackAttempt) || ackAttempt < 1) {
      throw new Error("agent_message_round_trip requires durable acknowledgedRunId and integer acknowledgedAttempt >= 1");
    }
    if (typeof evidence.deliveryRunId === "string" && evidence.deliveryRunId.trim().length > 0 && evidence.deliveryRunId.trim() !== ackRunId) {
      throw new Error("agent_message_round_trip deliveryRunId must match acknowledgedRunId");
    }
    if (typeof evidence.deliveryAttemptNumber === "number" && evidence.deliveryAttemptNumber !== ackAttempt) {
      throw new Error("agent_message_round_trip deliveryAttemptNumber must match acknowledgedAttempt");
    }
    const execCaps = Array.isArray((evidence.execution as Record<string, unknown> | undefined)?.capabilities)
      ? ((evidence.execution as Record<string, unknown>).capabilities as unknown[])
      : [];
    const requiresSleepingResume = evidence.requiresSleepingResume === true || execCaps.includes("native-reply-resume");
    if (requiresSleepingResume && evidence.sleepingResume === undefined) {
      throw new Error(
        "agent_message_round_trip requires sleepingResume evidence when the target worker declares native-reply-resume",
      );
    }
    if (evidence.sleepingResume !== undefined) {
      const sr = evidence.sleepingResume as Record<string, unknown>;
      if (!sr || typeof sr !== "object" || Array.isArray(sr)) {
        throw new Error("agent_message_round_trip sleepingResume must be an object");
      }
      const origAttempt = typeof sr.originalAttempt === "number" ? sr.originalAttempt : NaN;
      const resumedAttempt = typeof sr.resumedAttempt === "number" ? sr.resumedAttempt : NaN;
      const srAckAttempt = typeof sr.acknowledgedAttempt === "number" ? sr.acknowledgedAttempt : NaN;
      if (!Number.isInteger(origAttempt) || origAttempt < 1 || !Number.isInteger(resumedAttempt) || resumedAttempt <= origAttempt) {
        throw new Error("agent_message_round_trip sleepingResume requires integer originalAttempt >= 1 and resumedAttempt > originalAttempt");
      }
      for (const f of ["deliveryDispatchIdempotencyKey", "deliveryRunId", "destinationAgentId", "acknowledgedRunId"]) {
        if (typeof sr[f] !== "string" || !(sr[f] as string).trim()) {
          throw new Error(`agent_message_round_trip sleepingResume requires non-empty ${f}`);
        }
      }
      if (sr.deliveryRunId !== sr.acknowledgedRunId || srAckAttempt !== resumedAttempt) {
        throw new Error("agent_message_round_trip sleepingResume acknowledgedRunId/acknowledgedAttempt must match deliveryRunId/resumedAttempt");
      }
      if (sr.noDuplicateAttempt !== true) {
        throw new Error("agent_message_round_trip sleepingResume requires noDuplicateAttempt=true");
      }
    }
  } else if (kind === "webui_round_trip") {
    const protocols = evidence.protocols as Record<string, unknown> | undefined;
    for (const proto of ["kontrol.webui-agent-message.v1", "kontrol.review-browser-prompt.v1", "kontrol.webui-supervisor-decision.v1"]) {
      if (!protocols || !protocols[proto]) {
        throw new Error(`webui_round_trip requires settled protocol evidence for ${proto}`);
      }
    }
    if (evidence.authenticatedSettlement !== true) {
      throw new Error("webui_round_trip requires authenticatedSettlement=true");
    }
  } else if (kind === "persistent_review_loop") {
    const isNativeMcpAcp = evidence.conversationMode === "native_mcp_acp" || evidence.transport === "native_mcp_acp";
    if (isNativeMcpAcp) {
      for (const field of ["workSessionId", "firstSubmissionId", "secondSubmissionId", "firstFeedbackId", "secondFeedbackId"]) {
        if (typeof evidence[field] !== "string" || !(evidence[field] as string).trim()) {
          throw new Error(`persistent_review_loop (native_mcp_acp) requires ${field}`);
        }
      }
      if (evidence.firstSubmissionId === evidence.secondSubmissionId) {
        throw new Error("persistent_review_loop requires two distinct submission IDs");
      }
      if (evidence.firstFeedbackId === evidence.secondFeedbackId) {
        throw new Error("persistent_review_loop requires two distinct feedback IDs");
      }
      if (typeof evidence.completedRounds !== "number" || !Number.isInteger(evidence.completedRounds) || evidence.completedRounds < 2) {
        throw new Error("persistent_review_loop requires completedRounds >= 2");
      }
    } else {
      const isSessionThread = evidence.conversationMode === "persistent_session_thread";
      const requiredFields = isSessionThread
        ? ["workspaceProjectId", "reviewThreadId", "conversationKey"]
        : ["workspaceProjectId", "webuiProjectBindingId", "reviewThreadId", "conversationKey"];
      for (const field of requiredFields) {
        if (typeof evidence[field] !== "string" || !(evidence[field] as string).trim()) {
          throw new Error(`persistent_review_loop requires ${field}`);
        }
      }
      if (typeof evidence.conversationFingerprint !== "string" || !HEX_SHA256_RE.test(evidence.conversationFingerprint)) {
        throw new Error("persistent_review_loop requires a valid 64-char conversationFingerprint");
      }
      if (typeof evidence.routeEpoch !== "number" || !Number.isInteger(evidence.routeEpoch) || evidence.routeEpoch < 1) {
        throw new Error("persistent_review_loop requires integer routeEpoch >= 1");
      }
      if (typeof evidence.firstSubmissionId !== "string" || typeof evidence.secondSubmissionId !== "string"
        || evidence.firstSubmissionId === evidence.secondSubmissionId) {
        throw new Error("persistent_review_loop requires two distinct submission IDs");
      }
      if (typeof evidence.firstAttemptId !== "string" || typeof evidence.secondAttemptId !== "string"
        || evidence.firstAttemptId === evidence.secondAttemptId) {
        throw new Error("persistent_review_loop requires two distinct browser attempt IDs");
      }
      if (typeof evidence.completedRounds !== "number" || !Number.isInteger(evidence.completedRounds) || evidence.completedRounds < 2) {
        throw new Error("persistent_review_loop requires completedRounds >= 2");
      }
      const workers = evidence.workerExecutionIdentities;
      if (!Array.isArray(workers) || workers.length === 0) {
        throw new Error("persistent_review_loop requires workerExecutionIdentities");
      }
    }
  } else if (kind === "external_reviewer_round_trip") {
    for (const field of [
      "enrollmentId",
      "transport",
      "firstInvocationId",
      "firstSubmissionId",
      "firstSettlementReceiptId",
      "secondInvocationId",
      "secondSubmissionId",
      "secondSettlementReceiptId",
    ]) {
      if (typeof evidence[field] !== "string" || !(evidence[field] as string).trim()) {
        throw new Error(`external_reviewer_round_trip requires ${field}`);
      }
    }
    if (typeof evidence.enrollmentGeneration !== "number" || !Number.isInteger(evidence.enrollmentGeneration) || evidence.enrollmentGeneration < 1) {
      throw new Error("external_reviewer_round_trip requires integer enrollmentGeneration >= 1");
    }
    if (!["scheduled_pull", "mcp_events", "https_webhook", "email_relay"].includes(String(evidence.transport))) {
      throw new Error("external_reviewer_round_trip requires a valid external transport");
    }
    // K18-020: the receipt binds the EXACT provider installation identity —
    // a generic external reviewer receipt must never qualify a different
    // provider adapter or configuration. Cross-provider (replacement) runs
    // record BOTH installations and the authorized replacement transaction.
    // The AUTHORITATIVE binding check runs in the DB verifier
    // (external-reviewer-evidence.ts) against the accepted dispatch
    // attempts; here we only validate shape of supplied fields.
    if (evidence.reviewerProvider !== undefined
      && (typeof evidence.reviewerProvider !== "string" || !evidence.reviewerProvider.trim())) {
      throw new Error("external_reviewer_round_trip reviewerProvider must be a nonempty string when supplied");
    }
    if (evidence.crossProviderReplacement !== undefined) {
      const replacement = evidence.crossProviderReplacement as Record<string, unknown>;
      for (const field of ["round1Provider", "round2Provider", "replacementTransactionId"]) {
        if (typeof replacement[field] !== "string" || !(replacement[field] as string).trim()) {
          throw new Error(`external_reviewer_round_trip crossProviderReplacement requires ${field}`);
        }
      }
      // K20-001: cross-provider qualification carries a SECOND authenticated
      // enrollment identity for round 2; both must be supplied and distinct.
      if (typeof evidence.secondEnrollmentId !== "string" || !evidence.secondEnrollmentId.trim()) {
        throw new Error("external_reviewer_round_trip crossProviderReplacement requires secondEnrollmentId");
      }
      if (
        evidence.secondEnrollmentId.trim() === (evidence.enrollmentId as string).trim()
      ) {
        throw new Error("external_reviewer_round_trip crossProviderReplacement requires a second enrollment DISTINCT from the primary");
      }
      if (
        typeof evidence.secondEnrollmentGeneration !== "number"
        || !Number.isInteger(evidence.secondEnrollmentGeneration)
        || evidence.secondEnrollmentGeneration < 1
      ) {
        throw new Error("external_reviewer_round_trip crossProviderReplacement requires integer secondEnrollmentGeneration >= 1");
      }
    } else if (evidence.secondEnrollmentId !== undefined || evidence.secondEnrollmentGeneration !== undefined) {
      throw new Error("external_reviewer_round_trip secondEnrollmentId/secondEnrollmentGeneration are only valid with crossProviderReplacement");
    }
    if (evidence.firstInvocationId === evidence.secondInvocationId) {
      throw new Error("external_reviewer_round_trip requires two distinct invocation IDs");
    }
    if (evidence.firstSubmissionId === evidence.secondSubmissionId) {
      throw new Error("external_reviewer_round_trip requires two distinct submission IDs");
    }
    if (evidence.firstSettlementReceiptId === evidence.secondSettlementReceiptId) {
      throw new Error("external_reviewer_round_trip requires two distinct settlement receipt IDs");
    }
    if (
      evidence.firstSettlementReceiptId !== evidence.firstInvocationId
      || evidence.secondSettlementReceiptId !== evidence.secondInvocationId
    ) {
      throw new Error("external_reviewer_round_trip settlement receipt IDs must match their canonical invocation IDs");
    }
    if (evidence.browserAutomationUsed !== false) {
      throw new Error("external_reviewer_round_trip requires browserAutomationUsed=false");
    }
    const workers = evidence.workerExecutionIdentities;
    if (!Array.isArray(workers) || workers.length === 0) {
      throw new Error("external_reviewer_round_trip requires workerExecutionIdentities");
    }
    // K-WAKE-R12-008: Do NOT require manufactured `externalExecutionId` for
    // notification-only transports (`mcp_events`, `email_relay`) or `scheduled_pull`.
    // When `externalExecutionId` is supplied, require it to be a non-empty string.
    if (
      evidence.externalExecutionId !== undefined
      && (typeof evidence.externalExecutionId !== "string" || !evidence.externalExecutionId.trim())
    ) {
      throw new Error("external_reviewer_round_trip externalExecutionId must be a non-empty string when provided");
    }
  } else if (kind === "native_surface_round_trip") {
    if (evidence.capabilityNegotiated !== true || evidence.protocolVersion !== 1) {
      throw new Error("native_surface_round_trip requires capabilityNegotiated=true and protocolVersion=1");
    }
    if (evidence.adapterEventProjected !== true) {
      throw new Error("native_surface_round_trip requires adapterEventProjected=true");
    }
    if (typeof evidence.agentId !== "string" || evidence.agentId.trim().length === 0 || evidence.agentIdentityAuthoritative !== true) {
      throw new Error("native_surface_round_trip requires non-empty authoritative agentId and agentIdentityAuthoritative=true");
    }
    if (evidence.sanitizationVerified !== true) {
      throw new Error("native_surface_round_trip requires sanitizationVerified=true");
    }
    const approval = evidence.approvalLifecycle as Record<string, unknown> | undefined;
    if (
      !approval
      || typeof approval.approvalId !== "string"
      || approval.approvalId.trim().length === 0
      || approval.sawPresented !== true
      || approval.sawAcknowledged !== true
      || approval.decisionCommitted !== true
    ) {
      throw new Error(
        "native_surface_round_trip requires approvalLifecycle with approvalId, sawPresented=true, sawAcknowledged=true, and decisionCommitted=true",
      );
    }
    if (
      evidence.hostReplyAccepted !== true
      || evidence.hostReplyDelivered !== true
      || evidence.hostReplyAcknowledged !== true
      || typeof evidence.replyId !== "string"
      || evidence.replyId.trim().length === 0
      || typeof evidence.replyMessageId !== "string"
      || evidence.replyMessageId.trim().length === 0
    ) {
      throw new Error(
        "native_surface_round_trip requires hostReplyAccepted=true, hostReplyDelivered=true, hostReplyAcknowledged=true, replyId, and replyMessageId",
      );
    }
    const nsAckRunId = typeof evidence.acknowledgedRunId === "string" ? evidence.acknowledgedRunId.trim() : "";
    const nsAckAttempt = typeof evidence.acknowledgedAttempt === "number" ? evidence.acknowledgedAttempt : NaN;
    const nsAckMs = typeof evidence.acknowledgedAt === "string" ? Date.parse(evidence.acknowledgedAt) : NaN;
    if (!nsAckRunId || !Number.isInteger(nsAckAttempt) || nsAckAttempt < 1 || !Number.isFinite(nsAckMs)) {
      throw new Error(
        "native_surface_round_trip requires durable worker acknowledgement provenance (acknowledgedRunId, integer acknowledgedAttempt >= 1, valid acknowledgedAt)",
      );
    }
    if (evidence.nonNativeClientIsolated !== true) {
      throw new Error("native_surface_round_trip requires nonNativeClientIsolated=true");
    }
    if (evidence.cursorReplayRecovered !== true) {
      throw new Error("native_surface_round_trip requires cursorReplayRecovered=true");
    }
  } else if (kind === "multi_participant_federation") {
    for (const field of [
      "workerParticipantId",
      "reviewerParticipantId",
      "parentWorkSessionId",
      "childWorkSessionId",
      "firstSubmissionId",
      "secondSubmissionId",
    ]) {
      if (typeof evidence[field] !== "string" || !(evidence[field] as string).trim()) {
        throw new Error(`multi_participant_federation requires non-empty ${field}`);
      }
    }
    if (evidence.workerParticipantId === evidence.reviewerParticipantId) {
      throw new Error("multi_participant_federation requires distinct workerParticipantId and reviewerParticipantId");
    }
    if (evidence.firstSubmissionId === evidence.secondSubmissionId) {
      throw new Error("multi_participant_federation requires two distinct submission IDs");
    }
    if (evidence.selfApprovalRejected !== true || evidence.unauthorizedDelegationRejected !== true) {
      throw new Error("multi_participant_federation requires selfApprovalRejected=true and unauthorizedDelegationRejected=true");
    }
    if (evidence.revocationEnforced !== true || evidence.cancellationPropagated !== true) {
      throw new Error("multi_participant_federation requires revocationEnforced=true and cancellationPropagated=true");
    }
  }
}

export interface QualificationReceiptInput {
  kind: QualificationKind;
  buildId: string;
  serverVersion: string;
  toolSurfaceVersion: string;
  subjectFingerprint: string;
  status: "passed" | "failed";
  evidence: Record<string, unknown>;
  workspaceSessionId?: string;
  workSessionId?: string;
  browserProfileId?: string;
  browserAuthRevision?: string;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: string;
  routeId?: string;
  routeEpoch?: number;
  agentId?: string;
  agentName?: string;
  agentGeneration?: string;
  provider?: string;
  model?: string;
  providerConfigSha256?: string;
  assuranceClass?: QualificationAssuranceClass;
  contractVersion?: number;
  createdAt?: string;
  expiresAt?: string;
}

export type QualificationReceipt = Omit<QualificationReceiptInput, "evidence"> & {
  id: string;
  evidenceJson: string;
  evidenceSha256: string;
  assuranceClass: QualificationAssuranceClass;
  contractVersion: number;
  createdAt: string;
};

function toReceipt(row: typeof runtimeQualificationReceipts.$inferSelect): QualificationReceipt {
  return {
    id: row.id,
    kind: row.kind as QualificationKind,
    buildId: row.buildId,
    serverVersion: row.serverVersion,
    toolSurfaceVersion: row.toolSurfaceVersion,
    subjectFingerprint: row.subjectFingerprint,
    status: row.status as "passed" | "failed",
    workspaceSessionId: row.workspaceSessionId ?? undefined,
    workSessionId: row.workSessionId ?? undefined,
    browserProfileId: row.browserProfileId ?? undefined,
    browserAuthRevision: row.browserAuthRevision ?? undefined,
    webuiProjectBindingId: row.webuiProjectBindingId ?? undefined,
    webuiProjectBindingRevision: row.webuiProjectBindingRevision ?? undefined,
    routeId: row.routeId ?? undefined,
    routeEpoch: row.routeEpoch ?? undefined,
    agentId: row.agentId ?? undefined,
    agentName: row.agentName ?? undefined,
    agentGeneration: row.agentGeneration ?? undefined,
    provider: row.provider ?? undefined,
    model: row.model ?? undefined,
    providerConfigSha256: row.providerConfigSha256 ?? undefined,
    evidenceJson: row.evidenceJson,
    evidenceSha256: row.evidenceSha256,
    assuranceClass: (row.assuranceClass as QualificationAssuranceClass) ?? "legacy_import",
    contractVersion: row.contractVersion ?? 1,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt ?? undefined,
  };
}

/** Durable operational qualification receipts. A receipt is immutable: a
 * changed build, tool surface, or subject fingerprint is a NEW claim and the
 * old receipt is STALE, never "close enough". Strict evidence validation is
 * enforced at this durable store boundary by default for all operational
 * assurance classes. */
const CANDIDATE_DIGEST_RE = /^[a-f0-9]{64}$/i;

export interface ResolvedRuntimeQualificationIdentity {
  buildId: string;
  toolSurfaceVersion: string;
  candidateContentSha256?: string;
}

export interface DeploymentQualificationIdentity {
  buildId: string;
  toolSurfaceVersion: string;
  candidateContentSha256: string;
}

export interface QualificationAcceptanceContext {
  deploymentId: string;
  candidateContentSha256: string;
  openedAt: string;
  expiresAt: string;
}

export interface RuntimeQualificationAuthorityContext {
  stateDir: string;
  getRuntimeIdentity?: () => ResolvedRuntimeQualificationIdentity | undefined;
  /** Optional static fields (supported alongside `getRuntimeIdentity`). */
  buildId?: string;
  toolSurfaceVersion?: string;
  candidateContentSha256?: string;
  executionMode?: "deployment_qualification" | "isolated_development";
}

/**
 * K-WAKE-R11-001, K-WAKE-R11-002 & K-WAKE-R12-001: Single shared runtime
 * qualification authority constructor used by BOTH production `createServer()`
 * AND strict CLI receipt import. In `deployment_qualification` mode, a valid
 * 64-hex `candidateContentSha256` from the validated release identity is MANDATORY.
 */
export function resolveRuntimeQualificationAuthority(input: {
  stateDir: string;
  buildId?: string;
  candidateContentSha256?: string;
  toolSurfaceVersion?: string;
  getToolSurfaceVersion?: () => string | undefined;
  executionMode?: "deployment_qualification" | "isolated_development";
}): RuntimeQualificationAuthorityContext {
  const executionMode = input.executionMode ?? "deployment_qualification";
  return {
    stateDir: input.stateDir,
    executionMode,
    getRuntimeIdentity: () => {
      const buildId = input.buildId?.trim();
      const toolSurfaceVersion = (input.getToolSurfaceVersion?.() ?? input.toolSurfaceVersion)?.trim();
      if (!buildId || !toolSurfaceVersion) return undefined;
      const candidateContentSha256 = input.candidateContentSha256?.trim();
      if (executionMode === "deployment_qualification") {
        if (!candidateContentSha256 || !CANDIDATE_DIGEST_RE.test(candidateContentSha256)) {
          return undefined;
        }
      } else if (candidateContentSha256 && !CANDIDATE_DIGEST_RE.test(candidateContentSha256)) {
        return undefined;
      }
      return {
        buildId,
        toolSurfaceVersion,
        ...(candidateContentSha256 ? { candidateContentSha256 } : {}),
      };
    },
  };
}

function resolveAuthoritativeIdentityFromContext(
  authority?: RuntimeQualificationAuthorityContext,
): ResolvedRuntimeQualificationIdentity | undefined {
  if (!authority) return undefined;
  const executionMode = authority.executionMode ?? "deployment_qualification";
  const resolved = authority.getRuntimeIdentity
    ? authority.getRuntimeIdentity()
    : {
        buildId: authority.buildId?.trim() ?? "",
        toolSurfaceVersion: authority.toolSurfaceVersion?.trim() ?? "",
        candidateContentSha256: authority.candidateContentSha256?.trim(),
      };
  if (!resolved?.buildId?.trim() || !resolved?.toolSurfaceVersion?.trim()) return undefined;
  const digest = resolved.candidateContentSha256?.trim();
  if (executionMode === "deployment_qualification") {
    if (!digest || !CANDIDATE_DIGEST_RE.test(digest)) return undefined;
  } else if (digest && !CANDIDATE_DIGEST_RE.test(digest)) {
    return undefined;
  }
  return {
    buildId: resolved.buildId.trim(),
    toolSurfaceVersion: resolved.toolSurfaceVersion.trim(),
    ...(digest ? { candidateContentSha256: digest } : {}),
  };
}

export class RuntimeQualificationReceiptStore {
  constructor(
    private readonly db: AppDatabase,
    private readonly authority?: RuntimeQualificationAuthorityContext,
  ) {}

  getAuthority(): RuntimeQualificationAuthorityContext | undefined {
    return this.authority;
  }

  record(input: QualificationReceiptInput, options?: { allowLegacy?: boolean }): QualificationReceipt {
    const assuranceClass: QualificationAssuranceClass = input.assuranceClass
      ?? (options?.allowLegacy ? "legacy_import" : "live_server_issued");
    const contractVersion = input.contractVersion
      ?? (assuranceClass === "legacy_import" ? 1 : CURRENT_QUALIFICATION_CONTRACT_VERSION);
    // K-WAKE-R9-006: Legacy-import options MUST NEVER bypass strict verification
    // while retaining an operational assurance class or current contract version!
    if (
      options?.allowLegacy
      && (OPERATIONAL_ASSURANCE_CLASSES.has(assuranceClass) || contractVersion >= CURRENT_QUALIFICATION_CONTRACT_VERSION)
    ) {
      throw new QualificationEvidenceError(
        "legacy_bypass_forbidden",
        "allowLegacy cannot bypass strict verification for an operational assuranceClass or current contractVersion.",
      );
    }
    const enforceStrict = !options?.allowLegacy && OPERATIONAL_ASSURANCE_CLASSES.has(assuranceClass);
    validateQualificationReceiptEvidence(input.kind, input.evidence, input.status, { strict: enforceStrict });

    const executeRecord = (): QualificationReceipt => {
      let persistedEvidence: Record<string, unknown> = input.evidence;
      let verifiedSubjectFingerprint = input.subjectFingerprint;
      let verifiedWorkSessionId = input.workSessionId;
      let verifiedRouteId = input.routeId;

      if (input.kind === "external_reviewer_round_trip" && input.status === "passed" && enforceStrict) {
        const sqlite = (this.db as unknown as { $client?: SqliteQueryLike }).$client;
        if (!sqlite) {
          throw new QualificationEvidenceError(
            "authoritative_database_unavailable",
            "Authoritative SQLite database handle is required to verify external_reviewer_round_trip qualification receipts.",
          );
        }
        // K-WAKE-R10-005, K-WAKE-R11-001, K-WAKE-R12-001 & K-WAKE-R12-002:
        // Passing operational external qualification MUST be backed by complete
        // server-owned deployment_qualification authority (including 64-hex
        // candidateContentSha256). Isolated development execution CANNOT issue
        // an operational assurance receipt!
        const executionMode = this.authority?.executionMode ?? "deployment_qualification";
        if (executionMode === "isolated_development" && OPERATIONAL_ASSURANCE_CLASSES.has(assuranceClass)) {
          throw new QualificationEvidenceError(
            "development_evidence_not_operational",
            "Isolated development execution cannot issue an operational qualification receipt; use a non-operational assuranceClass or deployment_qualification mode.",
          );
        }
        const authIdentity = resolveAuthoritativeIdentityFromContext(this.authority);
        if (!this.authority?.stateDir?.trim() || !authIdentity) {
          throw new QualificationEvidenceError(
            "qualification_runtime_authority_unavailable",
            "Complete server-owned runtime qualification authority (stateDir, buildId, toolSurfaceVersion, and candidateContentSha256 for deployment_qualification) is required to admit passing operational external_reviewer_round_trip receipts.",
          );
        }
        if (input.buildId !== authIdentity.buildId) {
          throw new QualificationEvidenceError(
            "qualification_build_mismatch",
            `Receipt buildId "${input.buildId}" does not match authoritative server build "${authIdentity.buildId}".`,
          );
        }
        if (input.toolSurfaceVersion !== authIdentity.toolSurfaceVersion) {
          throw new QualificationEvidenceError(
            "qualification_tool_surface_mismatch",
            `Receipt toolSurfaceVersion "${input.toolSurfaceVersion}" does not match authoritative server tool surface.`,
          );
        }
        if (
          typeof input.evidence.stateDir === "string"
          && input.evidence.stateDir.trim()
          && input.evidence.stateDir.trim() !== this.authority.stateDir
        ) {
          throw new QualificationEvidenceError(
            "qualification_state_dir_mismatch",
            "Caller-supplied stateDir conflicts with server-owned qualification authority.",
          );
        }
        const authoritativeStateDir = this.authority.stateDir;

        const verified = verifyExternalReviewerRoundTripEvidenceInDb(sqlite, input.evidence, {
          expectedBuildId: authIdentity.buildId,
          expectedCandidateContentSha256: authIdentity.candidateContentSha256,
          stateDir: authoritativeStateDir,
          executionMode,
        });
        if (!verified.ok) {
          throw new QualificationEvidenceError(verified.code, verified.reason);
        }
        if (verified.executionOriginStatus === "unverified") {
          throw new QualificationEvidenceError(
            "external_execution_origin_unverified",
            "External reviewer execution origin is unverified; passing operational qualification requires authoritative provider-attested or operator-controlled observation receipts for both rounds.",
          );
        }
        // K-WAKE-R9-006: Verify and bind workSessionId, routeId, and canonical
        // subjectFingerprint derived from the verified enrollment and server runtime!
        if (input.workSessionId && input.workSessionId !== verified.workSessionId) {
          throw new QualificationEvidenceError(
            "qualification_subject_mismatch",
            `Receipt workSessionId "${input.workSessionId}" does not match verified workSessionId "${verified.workSessionId}".`,
          );
        }
        if (input.routeId && input.routeId !== verified.routeId) {
          throw new QualificationEvidenceError(
            "qualification_subject_mismatch",
            `Receipt routeId "${input.routeId}" does not match verified routeId "${verified.routeId}".`,
          );
        }
        // K-WAKE-R11-006: Pass verified invocation protocol and (for mcp_events)
        // exact verified subscriptionId so receipt admission and operational
        // acceptance derive the EXACT same canonical subject fingerprint!
        const canonicalSubject = resolveExternalReviewerQualificationSubject(sqlite as unknown as SqliteDatabase, {
          buildId: authIdentity.buildId,
          toolSurfaceVersion: authIdentity.toolSurfaceVersion,
          enrollmentId: verified.enrollmentId,
          stateDir: authoritativeStateDir,
          protocol: verified.protocol,
          ...(verified.subscriptionId ? { subscriptionId: verified.subscriptionId } : {}),
        });
        if (!canonicalSubject.ok) {
          throw new QualificationEvidenceError(
            "qualification_subject_unresolved",
            `Unable to derive canonical qualification subject for verified enrollment "${verified.enrollmentId}": ${canonicalSubject.code} (missing ${canonicalSubject.missingFields.join(", ")}).`,
          );
        }
        // K-WAKE-R12-007 & K-WAKE-R13-005: For HTTPS webhook qualification, verify
        // that the historical persisted dispatch authority snapshot matches the
        // current subject's transport config, transportConfigRevision, and
        // credential generation!
        if (verified.transport === "https_webhook") {
          if (
            verified.verifiedTransportConfigId !== canonicalSubject.subject.transportConfigId
            || verified.verifiedTransportConfigRevision !== canonicalSubject.subject.transportConfigRevision
            || verified.verifiedCredentialRefId !== canonicalSubject.subject.transportCredentialRefId
            || verified.verifiedCredentialGeneration !== canonicalSubject.subject.transportCredentialGeneration
          ) {
            throw new QualificationEvidenceError(
              "webhook_dispatch_authority_stale",
              `Historical webhook dispatch authority (config=${verified.verifiedTransportConfigId ?? "none"}@${verified.verifiedTransportConfigRevision ?? "none"}, cred=${verified.verifiedCredentialRefId ?? "none"}@gen=${String(verified.verifiedCredentialGeneration)}) does not match current installation subject (config=${canonicalSubject.subject.transportConfigId ?? "none"}@${canonicalSubject.subject.transportConfigRevision ?? "none"}, cred=${canonicalSubject.subject.transportCredentialRefId ?? "none"}@gen=${String(canonicalSubject.subject.transportCredentialGeneration)}).`,
            );
          }
        }
        if (input.subjectFingerprint && input.subjectFingerprint !== canonicalSubject.fingerprint) {
          throw new QualificationEvidenceError(
            "qualification_subject_mismatch",
            `Receipt subjectFingerprint "${input.subjectFingerprint}" does not match verified canonical subject "${canonicalSubject.fingerprint}".`,
          );
        }
        verifiedSubjectFingerprint = canonicalSubject.fingerprint;
        verifiedWorkSessionId = verified.workSessionId;
        verifiedRouteId = verified.routeId;
        persistedEvidence = {
          ...input.evidence,
          verifiedWorkSessionId: verified.workSessionId,
          verifiedRouteId: verified.routeId,
          verifiedProtocol: verified.protocol,
          ...(verified.subscriptionId ? { verifiedSubscriptionId: verified.subscriptionId } : {}),
          verifiedExecutionOriginStatus: verified.executionOriginStatus,
          verifiedEvidenceStage: verified.evidenceStage,
          verifiedObservationReceiptIds: verified.observationReceiptIds,
          verifiedQualificationExecutionMode: executionMode,
          ...(verified.qualificationWindowId ? { verifiedQualificationWindowId: verified.qualificationWindowId } : {}),
          ...(verified.deploymentId ? { verifiedDeploymentId: verified.deploymentId } : {}),
          ...(verified.verifiedCandidateContentSha256
            ? { verifiedCandidateContentSha256: verified.verifiedCandidateContentSha256 }
            : {}),
          ...(verified.verifiedTransportConfigId ? { verifiedTransportConfigId: verified.verifiedTransportConfigId } : {}),
          ...(verified.verifiedTransportConfigRevision
            ? { verifiedTransportConfigRevision: verified.verifiedTransportConfigRevision }
            : {}),
          ...(verified.verifiedCredentialRefId ? { verifiedCredentialRefId: verified.verifiedCredentialRefId } : {}),
          ...(verified.verifiedCredentialGeneration !== undefined
            ? { verifiedCredentialGeneration: verified.verifiedCredentialGeneration }
            : {}),
        };
      }

      const now = input.createdAt ?? new Date().toISOString();
      const evidenceJson = canonicalJson(redactEvidence(persistedEvidence));
      const evidenceSha256 = canonicalEvidenceSha256(persistedEvidence);

      // K-WAKE-R14-003: Idempotent terminal receipt admission for the exact same
      // verified external_reviewer_round_trip qualification execution and evidence.
      // Never deduplicate merely by buildId + subjectFingerprint, since distinct
      // qualification executions can legitimately share those attributes.
      if (
        input.kind === "external_reviewer_round_trip"
        && input.status === "passed"
        && enforceStrict
        && verifiedWorkSessionId
        && verifiedRouteId
      ) {
        const existingRow = this.db.select().from(runtimeQualificationReceipts)
          .where(and(
            eq(runtimeQualificationReceipts.kind, input.kind),
            eq(runtimeQualificationReceipts.buildId, input.buildId),
            eq(runtimeQualificationReceipts.toolSurfaceVersion, input.toolSurfaceVersion),
            eq(runtimeQualificationReceipts.subjectFingerprint, verifiedSubjectFingerprint),
            eq(runtimeQualificationReceipts.workSessionId, verifiedWorkSessionId),
            eq(runtimeQualificationReceipts.routeId, verifiedRouteId),
            eq(runtimeQualificationReceipts.evidenceSha256, evidenceSha256),
            eq(runtimeQualificationReceipts.status, "passed"),
            eq(runtimeQualificationReceipts.assuranceClass, assuranceClass),
            eq(runtimeQualificationReceipts.contractVersion, contractVersion),
          ))
          .orderBy(desc(runtimeQualificationReceipts.createdAt))
          .limit(1)
          .get();
        if (existingRow) {
          return toReceipt(existingRow);
        }
      }

      const receipt: QualificationReceipt = {
        ...input,
        subjectFingerprint: verifiedSubjectFingerprint,
        ...(verifiedWorkSessionId ? { workSessionId: verifiedWorkSessionId } : {}),
        ...(verifiedRouteId ? { routeId: verifiedRouteId } : {}),
        id: randomUUID(),
        evidenceJson,
        evidenceSha256,
        assuranceClass,
        contractVersion,
        createdAt: now,
      };
      this.db.insert(runtimeQualificationReceipts).values({
        id: receipt.id,
        kind: receipt.kind,
        buildId: receipt.buildId,
        serverVersion: receipt.serverVersion,
        toolSurfaceVersion: receipt.toolSurfaceVersion,
        subjectFingerprint: receipt.subjectFingerprint,
        workspaceSessionId: receipt.workspaceSessionId ?? null,
        workSessionId: receipt.workSessionId ?? null,
        browserProfileId: receipt.browserProfileId ?? null,
        browserAuthRevision: receipt.browserAuthRevision ?? null,
        webuiProjectBindingId: receipt.webuiProjectBindingId ?? null,
        webuiProjectBindingRevision: receipt.webuiProjectBindingRevision ?? null,
        routeId: receipt.routeId ?? null,
        routeEpoch: receipt.routeEpoch ?? null,
        agentId: receipt.agentId ?? null,
        agentName: receipt.agentName ?? null,
        agentGeneration: receipt.agentGeneration ?? null,
        provider: receipt.provider ?? null,
        model: receipt.model ?? null,
        providerConfigSha256: receipt.providerConfigSha256 ?? null,
        evidenceJson: receipt.evidenceJson,
        evidenceSha256: receipt.evidenceSha256,
        status: receipt.status,
        assuranceClass: receipt.assuranceClass,
        contractVersion: receipt.contractVersion,
        createdAt: receipt.createdAt,
        expiresAt: receipt.expiresAt ?? null,
      }).run();
      return receipt;
    };

    const sqlite = (this.db as unknown as { $client?: SqliteQueryLike }).$client;
    if (
      input.kind === "external_reviewer_round_trip"
      && input.status === "passed"
      && enforceStrict
      && sqlite?.transaction
    ) {
      return sqlite.transaction(executeRecord)();
    }
    return executeRecord();
  }

  current(params: {
    kind: QualificationKind;
    buildId: string;
    subjectFingerprint: string;
    toolSurfaceVersion?: string;
    at?: string;
    /** K-WAKE-R12-003: Optional deployment-window acceptance context requiring receipt provenance bound to the exact active deployment! */
    acceptanceContext?: QualificationAcceptanceContext;
  }): QualificationReceipt | undefined {
    const at = params.at ?? new Date().toISOString();
    const filters = [
      eq(runtimeQualificationReceipts.kind, params.kind),
      eq(runtimeQualificationReceipts.buildId, params.buildId),
      eq(runtimeQualificationReceipts.subjectFingerprint, params.subjectFingerprint),
      eq(runtimeQualificationReceipts.status, "passed"),
      sql`${runtimeQualificationReceipts.assuranceClass} in ('live_server_issued', 'strict_import')`,
      sql`${runtimeQualificationReceipts.contractVersion} >= ${CURRENT_QUALIFICATION_CONTRACT_VERSION}`,
      sql`(${runtimeQualificationReceipts.expiresAt} is null or ${runtimeQualificationReceipts.expiresAt} > ${at})`,
    ];
    if (params.toolSurfaceVersion) {
      filters.push(eq(runtimeQualificationReceipts.toolSurfaceVersion, params.toolSurfaceVersion));
    }
    const rows = this.db.select().from(runtimeQualificationReceipts)
      .where(and(...filters))
      .orderBy(desc(runtimeQualificationReceipts.createdAt))
      .limit(params.acceptanceContext ? 50 : 1)
      .all();
    if (!params.acceptanceContext) {
      return rows[0] ? toReceipt(rows[0]) : undefined;
    }
    const ctx = params.acceptanceContext;
    const openedMs = Date.parse(ctx.openedAt);
    const expiresMs = Date.parse(ctx.expiresAt);
    for (const row of rows) {
      const receipt = toReceipt(row);
      let ev: Record<string, unknown> = {};
      try {
        ev = JSON.parse(receipt.evidenceJson) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (params.kind === "external_reviewer_round_trip") {
        if (ev.verifiedQualificationExecutionMode !== "deployment_qualification") continue;
        if (ev.verifiedDeploymentId !== ctx.deploymentId) continue;
        if (ev.verifiedCandidateContentSha256 !== ctx.candidateContentSha256) continue;
      }
      const createdMs = Date.parse(receipt.createdAt);
      if (Number.isFinite(openedMs) && Number.isFinite(createdMs) && createdMs < openedMs) continue;
      if (Number.isFinite(expiresMs) && Number.isFinite(createdMs) && createdMs > expiresMs) continue;
      return receipt;
    }
    return undefined;
  }

  hasCurrent(params: Parameters<RuntimeQualificationReceiptStore["current"]>[0]): boolean {
    return Boolean(this.current(params));
  }

  list(kind?: QualificationKind, limit = 20): QualificationReceipt[] {
    const rows = kind
      ? this.db.select().from(runtimeQualificationReceipts)
          .where(eq(runtimeQualificationReceipts.kind, kind))
          .orderBy(desc(runtimeQualificationReceipts.createdAt)).limit(limit).all()
      : this.db.select().from(runtimeQualificationReceipts)
          .orderBy(desc(runtimeQualificationReceipts.createdAt)).limit(limit).all();
    return rows.map(toReceipt);
  }
}
