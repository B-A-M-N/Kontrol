/**
 * Durable WebUI-turn authority primitive (P0.8, P0.17).
 *
 * Factors ONE shared durable turn envelope validator used identically by:
 *   - `authorizeWebUiTurn` (settlement for supervisor_decision, agent_message, review_handoff)
 *   - `authorizeWebUiInspection` (read/grep/glob/ls/git_*)
 *   - `authorizeWebUiReviewSubmissionRead` (get_review_submission)
 *
 * Common checks enforced on EVERY call:
 *   - exact authenticated principal (no missing principal, no aliases)
 *   - active review thread + exact route epoch
 *   - active native_cdp review route + exact browser profile
 *   - current browser profile generation
 *   - exact Project binding ID, binding revision, context revision, context SHA-256,
 *     and live `validateRouteProjectBinding` (active, matching local project & auth revision)
 *   - exact work session and exact workspace session
 *   - allowed attempt state (`prompt_accepted`, `model_generating`, `generation_finished`,
 *     `awaiting_feedback`, `uncertain`)
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  reviewBrowserProfiles,
  reviewBrowserTurns,
  reviewRoutes,
  reviewThreadMessages,
  reviewThreads,
  reviewHandoffs,
  workSessions,
} from "../db/schema.js";
import type { WebUiTurnProtocol } from "../review-thread/reviewer-job-store.js";
import { validateRouteProjectBinding } from "../webui-projects/validation.js";
import { isProtocolPermittedForRoutePurpose } from "../review-routing/spec.js";

export const WEBUI_TURN_SETTLEMENT_STATES = new Set([
  "prompt_accepted",
  "model_generating",
  "generation_finished",
  "awaiting_feedback",
  "uncertain",
]);

export interface DurableTurnEnvelope {
  attemptId: string;
  messageId: string;
  messageKind: "supervisor_decision" | "agent_message" | "review_handoff" | "human_approval_notice";
  reviewThreadId: string;
  routeId: string;
  routeEpoch: number;
  workSessionId: string;
  workspaceSessionId: string;
  resourceId: string;
  profileId: string;
  reviewerPrincipalId: string;
  conversationPolicy: "fresh" | "pinned";
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
  state: string;
}

export type DurableTurnEnvelopeResult =
  | { ok: true; envelope: DurableTurnEnvelope }
  | { ok: false; code: string; message: string };

export function validateDurableTurnEnvelope(input: {
  database: DatabaseHandle;
  deliveryId?: string;
  authenticatedPrincipalId?: string;
  allowAlreadySettled?: boolean;
}): DurableTurnEnvelopeResult {
  const attemptId = input.deliveryId?.trim();
  if (!attemptId) {
    return { ok: false, code: "missing_delivery_id", message: "WebUI turn authorization requires an exact deliveryId." };
  }
  const principal = input.authenticatedPrincipalId?.trim();
  if (!principal) {
    return {
      ok: false,
      code: "missing_authenticated_principal",
      message: "WebUI turn authorization requires an authenticated reviewer principal.",
    };
  }

  const attempt = input.database.db.select().from(reviewBrowserTurns)
    .where(eq(reviewBrowserTurns.id, attemptId)).get();
  if (!attempt) {
    return { ok: false, code: "unknown_delivery", message: `Unknown WebUI delivery attempt: ${attemptId}.` };
  }

  const stateAllowed = WEBUI_TURN_SETTLEMENT_STATES.has(attempt.state)
    || (input.allowAlreadySettled === true && (attempt.state === "settled" || attempt.state === "feedback_committed"));
  if (!stateAllowed) {
    return {
      ok: false,
      code: "attempt_state_not_settleable",
      message: `Delivery ${attemptId} is in state "${attempt.state}" and cannot authorize this operation.`,
    };
  }

  const message = input.database.db.select().from(reviewThreadMessages)
    .where(eq(reviewThreadMessages.id, attempt.reviewMessageId)).get();
  if (!message) {
    return { ok: false, code: "missing_message", message: `Browser turn ${attemptId} has no durable message record.` };
  }

  const thread = input.database.db.select().from(reviewThreads)
    .where(eq(reviewThreads.id, attempt.reviewThreadId)).get();
  if (!thread || thread.status !== "active" || thread.routeEpoch !== attempt.routeEpoch) {
    return {
      ok: false,
      code: "inactive_thread",
      message: `Review thread for delivery ${attemptId} is not active or route epoch changed.`,
    };
  }

  const route = input.database.db.select().from(reviewRoutes)
    .where(eq(reviewRoutes.id, thread.routeId)).get();
  if (!route || route.status !== "active" || route.routeEpoch !== attempt.routeEpoch
    || route.deliveryTransport !== "native_cdp" || route.browserProfileId !== attempt.profileId) {
    return {
      ok: false,
      code: "inactive_route",
      message: `Review route for delivery ${attemptId} is inactive, mismatched, or not native_cdp.`,
    };
  }
  // Strict exact reviewer principal matching — NO alias fallbacks.
  if (!thread.reviewerPrincipalId) {
    return {
      ok: false,
      code: "unbound_reviewer_principal",
      message: `Review thread ${thread.id} has no bound reviewer principal.`,
    };
  }
  if (thread.reviewerPrincipalId !== principal) {
    return {
      ok: false,
      code: "principal_mismatch",
      message: `Delivery ${attemptId} is bound to reviewer principal "${thread.reviewerPrincipalId}", not "${principal}".`,
    };
  }

  // Check browser profile generation currency when profile row exists in DB.
  const profile = input.database.db.select().from(reviewBrowserProfiles)
    .where(eq(reviewBrowserProfiles.id, attempt.profileId)).get();
  if (profile && attempt.browserGeneration !== null && profile.generation !== attempt.browserGeneration) {
    return {
      ok: false,
      code: "stale_browser_generation",
      message: `Delivery ${attemptId} belongs to stale browser generation ${attempt.browserGeneration} (current: ${profile.generation}).`,
    };
  }

  // P0.7 / P0.8: Verify full Project binding tuple (ID + revision + context revision + context SHA-256).
  if (route.webuiProjectBindingId || attempt.webuiProjectBindingId) {
    if (route.webuiProjectBindingId !== attempt.webuiProjectBindingId) {
      return {
        ok: false,
        code: "project_binding_mismatch",
        message: `Delivery ${attemptId} project binding (${attempt.webuiProjectBindingId ?? "none"}) does not match route project binding (${route.webuiProjectBindingId ?? "none"}).`,
      };
    }
    if (
      route.webuiProjectBindingRevision !== null
      && attempt.webuiProjectBindingRevision !== null
      && route.webuiProjectBindingRevision !== attempt.webuiProjectBindingRevision
    ) {
      return {
        ok: false,
        code: "project_binding_revision_mismatch",
        message: `Delivery ${attemptId} project binding revision (${attempt.webuiProjectBindingRevision}) does not match route revision (${route.webuiProjectBindingRevision}).`,
      };
    }
    const validated = validateRouteProjectBinding({
      database: input.database,
      bindingId: route.webuiProjectBindingId!,
      expectedBindingRevision: attempt.webuiProjectBindingRevision ?? route.webuiProjectBindingRevision ?? undefined,
      expectedBrowserProfileId: attempt.profileId,
      workSessionId: message.workSessionId,
      requireVerifiedIsolation: false, // Already enforced at route/claim; still verify active + auth rev + local project
    });
    if (!validated.ok) {
      return { ok: false, code: validated.code, message: validated.message };
    }
    if (
      attempt.projectContextRevision !== null
      && validated.binding.contextPolicyVersion !== attempt.projectContextRevision
    ) {
      return {
        ok: false,
        code: "project_context_revision_mismatch",
        message: `Delivery ${attemptId} context policy revision (${attempt.projectContextRevision}) does not match binding (${validated.binding.contextPolicyVersion}).`,
      };
    }
    if (
      attempt.projectContextSha256 !== null
      && validated.binding.contextPolicySha256 !== attempt.projectContextSha256
    ) {
      return {
        ok: false,
        code: "project_context_sha_mismatch",
        message: `Delivery ${attemptId} context policy hash does not match current binding.`,
      };
    }
    if (!attempt.projectPolicyReceiptSha256 || !attempt.projectPolicyVerifiedAt) {
      return {
        ok: false,
        code: "project_policy_receipt_missing",
        message: `Delivery ${attemptId} is missing a live exact-turn Project-policy verification receipt.`,
      };
    }
  }

  const ws = input.database.db.select({ workspaceSessionId: workSessions.workspaceSessionId })
    .from(workSessions)
    .where(eq(workSessions.id, message.workSessionId))
    .get();
  if (!ws) {
    return { ok: false, code: "work_session_missing", message: `Work session ${message.workSessionId} not found.` };
  }

  const messageKind = message.kind === "supervisor_decision"
    ? "supervisor_decision"
    : message.kind === "agent_message"
      ? "agent_message"
      : message.kind === "human_approval_notice"
        ? "human_approval_notice"
        : "review_handoff";

  return {
    ok: true,
    envelope: {
      attemptId: attempt.id,
      messageId: message.id,
      messageKind,
      reviewThreadId: thread.id,
      routeId: route.id,
      routeEpoch: attempt.routeEpoch,
      workSessionId: message.workSessionId,
      workspaceSessionId: ws.workspaceSessionId,
      resourceId: message.handoffId,
      profileId: attempt.profileId,
      reviewerPrincipalId: thread.reviewerPrincipalId,
      conversationPolicy: attempt.conversationPolicy === "fresh" ? "fresh" : "pinned",
      webuiProjectBindingId: attempt.webuiProjectBindingId ?? undefined,
      webuiProjectBindingRevision: attempt.webuiProjectBindingRevision ?? undefined,
      state: attempt.state,
    },
  };
}

export type DeliverySettlementAuthorityResolution =
  | {
    found: true;
    deliveryId: string;
    routeId: string;
    routeEpoch: number;
    settlementMode: "reviewer_only" | "delivery_scoped_client";
    expectedReturnPathPrincipalId?: string;
    expectedConnectorIdentity?: string;
  }
  | { found: false };

/**
 * Resolve the immutable persisted route settlement mode for one durable
 * browser delivery attempt. Callers MUST dispatch authorization according to
 * this persisted route contract rather than guessing from transport role alone.
 */
export function resolveDeliverySettlementAuthority(
  database: DatabaseHandle,
  deliveryId?: string,
): DeliverySettlementAuthorityResolution {
  const trimmed = deliveryId?.trim();
  if (!trimmed) return { found: false };
  const row = database.sqlite.prepare(`
    select t.id as deliveryId,
           t.route_epoch as routeEpoch,
           rr.id as routeId,
           rr.settlement_mode as settlementMode,
           rr.expected_return_path_principal_id as expectedReturnPathPrincipalId,
           rr.expected_connector_identity as expectedConnectorIdentity
      from review_browser_turns t
      join review_threads rt on rt.id = t.review_thread_id
      join review_routes rr on rr.id = rt.route_id
     where t.id = ?
     limit 1
  `).get(trimmed) as {
    deliveryId: string;
    routeEpoch: number;
    routeId: string;
    settlementMode: string | null;
    expectedReturnPathPrincipalId: string | null;
    expectedConnectorIdentity: string | null;
  } | undefined;
  if (!row) return { found: false };
  return {
    found: true,
    deliveryId: row.deliveryId,
    routeId: row.routeId,
    routeEpoch: row.routeEpoch,
    settlementMode: row.settlementMode === "delivery_scoped_client" ? "delivery_scoped_client" : "reviewer_only",
    ...(row.expectedReturnPathPrincipalId?.trim() ? { expectedReturnPathPrincipalId: row.expectedReturnPathPrincipalId.trim() } : {}),
    ...(row.expectedConnectorIdentity?.trim() ? { expectedConnectorIdentity: row.expectedConnectorIdentity.trim() } : {}),
  };
}

/**
 * Narrow AgentGateway-client authority for one immutable browser-delivered
 * review handoff. This is deliberately separate from
 * validateDurableTurnEnvelope(): reviewer connections keep their strict
 * principal binding, while a client must prove possession of the random
 * capability delivered in this exact turn and is then atomically bound to it.
 */
export function authorizeWebUiClientDelivery(input: {
  database: DatabaseHandle;
  deliveryId?: string;
  settlementCapability?: string;
  authenticatedPrincipalId?: string;
  authenticatedConnectorIdentity?: string;
  workSessionId: string;
  submissionId: string;
  reviewEpoch: number;
  diffSha256: string;
  handoffId: string;
  routeEpoch: number;
  allowAlreadySettled?: boolean;
}): DurableTurnEnvelopeResult {
  return input.database.sqlite.transaction((): DurableTurnEnvelopeResult => {
  const deliveryId = input.deliveryId?.trim();
  const principal = input.authenticatedPrincipalId?.trim();
  const capability = input.settlementCapability;
  if (!deliveryId || !capability) {
    return { ok: false, code: "missing_delivery_capability", message: "Client settlement requires the exact deliveryId and its opaque settlement capability." };
  }
  if (!principal) {
    return { ok: false, code: "missing_authenticated_principal", message: "Client settlement requires an authenticated principal." };
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(capability)
    || Buffer.from(capability, "base64url").length !== 32
    || Buffer.from(capability, "base64url").toString("base64url") !== capability) {
    return { ok: false, code: "invalid_delivery_capability", message: "The delivery settlement capability is invalid." };
  }

  const attempt = input.database.db.select().from(reviewBrowserTurns)
    .where(eq(reviewBrowserTurns.id, deliveryId)).get();
  if (!attempt?.settlementCapabilitySha256 || !attempt.settlementCapabilitySha256) {
    return { ok: false, code: "delivery_capability_unavailable", message: "This browser delivery has no client settlement capability." };
  }
  const thread = input.database.db.select().from(reviewThreads)
    .where(eq(reviewThreads.id, attempt.reviewThreadId)).get();
  if (!thread?.reviewerPrincipalId) {
    return { ok: false, code: "unbound_reviewer_principal", message: "The browser delivery is not bound to an active reviewer thread." };
  }

  // Reuse every existing route/profile/generation/project/state check, passing
  // the server-bound browser reviewer principal (never the caller principal).
  const checked = validateDurableTurnEnvelope({
    database: input.database,
    deliveryId,
    authenticatedPrincipalId: thread.reviewerPrincipalId,
    allowAlreadySettled: input.allowAlreadySettled === true,
  });
  if (!checked.ok) return checked;
  const envelope = checked.envelope;
  const route = input.database.db.select().from(reviewRoutes)
    .where(eq(reviewRoutes.id, envelope.routeId)).get();
  if (route?.settlementMode !== "delivery_scoped_client") {
    return { ok: false, code: "delivery_client_settlement_disabled", message: "This review route is configured for reviewer-only settlement." };
  }
  if (route.expectedReturnPathPrincipalId && route.expectedReturnPathPrincipalId !== principal) {
    return {
      ok: false,
      code: "return_path_principal_mismatch",
      message: `Review route ${route.id} expects settlement from principal "${route.expectedReturnPathPrincipalId}", not "${principal}".`,
    };
  }
  const effectiveConnector = input.authenticatedConnectorIdentity?.trim();
  if (route.expectedConnectorIdentity && (!effectiveConnector || route.expectedConnectorIdentity !== effectiveConnector)) {
    return {
      ok: false,
      code: "return_path_connector_mismatch",
      message: `Review route ${route.id} expects settlement from connector "${route.expectedConnectorIdentity}", not "${effectiveConnector ?? "unattributed"}".`,
    };
  }
  if (!isProtocolPermittedForRoutePurpose(route.purpose ?? "review_loop", "review_handoff")) {
    return {
      ok: false,
      code: "route_purpose_protocol_forbidden",
      message: `Route purpose "${route.purpose ?? "review_loop"}" does not permit ordinary review_handoff client settlement.`,
    };
  }
  if (envelope.messageKind !== "review_handoff"
    || envelope.workSessionId !== input.workSessionId
    || envelope.resourceId !== input.handoffId
    || envelope.routeEpoch !== input.routeEpoch) {
    return { ok: false, code: "delivery_binding_mismatch", message: "The delivery does not match the exact review work session, handoff, or route epoch." };
  }
  const message = input.database.db.select().from(reviewThreadMessages)
    .where(eq(reviewThreadMessages.id, envelope.messageId)).get();
  const handoff = input.database.db.select().from(reviewHandoffs)
    .where(eq(reviewHandoffs.id, input.handoffId)).get();
  const activeAttempt = input.database.sqlite.prepare(`
    select id
      from review_browser_turns
     where review_message_id = ?
     order by attempt_number desc, created_at desc, id desc
     limit 1
  `).get(envelope.messageId) as { id: string } | undefined;
  if (!activeAttempt || activeAttempt.id !== deliveryId) {
    return { ok: false, code: "stale_delivery_attempt", message: "Only the latest browser attempt for this immutable review delivery can be settled." };
  }
  if (!message || message.workSessionId !== input.workSessionId
    || message.submissionId !== input.submissionId
    || message.reviewEpoch !== input.reviewEpoch
    || message.routeEpoch !== input.routeEpoch
    || !handoff || handoff.workSessionId !== input.workSessionId
    || handoff.submissionId !== input.submissionId
    || handoff.reviewEpoch !== input.reviewEpoch
    || handoff.diffSha256 !== input.diffSha256
    || handoff.routeEpoch !== input.routeEpoch
    || (!(["ready", "awaiting_attachment", "claimed"].includes(handoff.status)
      || (input.allowAlreadySettled === true
        && attempt.settlementPrincipalId === principal
        && handoff.status === "feedback_committed")))) {
    return { ok: false, code: "review_binding_mismatch", message: "The delivery does not match the exact active submission, review epoch, diff, and handoff." };
  }
  const capabilitySha256 = createHash("sha256").update(capability, "utf8").digest("hex");
  const expectedCapabilityHash = Buffer.from(attempt.settlementCapabilitySha256, "hex");
  const actualCapabilityHash = Buffer.from(capabilitySha256, "hex");
  if (expectedCapabilityHash.length !== actualCapabilityHash.length
    || !timingSafeEqual(actualCapabilityHash, expectedCapabilityHash)) {
    return { ok: false, code: "invalid_delivery_capability", message: "The delivery settlement capability is invalid." };
  }

  if (attempt.state === "settled" || attempt.state === "feedback_committed") {
    if (input.allowAlreadySettled !== true || attempt.settlementPrincipalId !== principal) {
      return { ok: false, code: "delivery_already_settled", message: "This delivery is already settled and cannot be claimed or replayed by this principal." };
    }
    return checked;
  }

  const now = new Date().toISOString();
  const claimed = input.database.sqlite.prepare(`
    update review_browser_turns
       set settlement_principal_id = coalesce(settlement_principal_id, ?),
           settlement_claimed_at = coalesce(settlement_claimed_at, ?)
     where id = ?
       and settlement_capability_sha256 = ?
       and (settlement_principal_id is null or settlement_principal_id = ?)
       and state in ('prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain')
  `).run(principal, now, deliveryId, capabilitySha256, principal);
  if (claimed.changes !== 1) {
    return { ok: false, code: "delivery_claim_conflict", message: "This review delivery is already bound to another principal or is no longer active." };
  }
  return checked;
  })();
}

/**
 * Shared protocol-scoped cryptographic capability verification and atomic
 * principal binding for non-review WebUI protocols (`agent_message`,
 * `supervisor_decision`, `human_approval_notice`).
 *
 * Strictly enforces `envelope.messageKind === expectedKind` so a capability
 * issued for one protocol can NEVER authorize operations in another protocol.
 */
function authorizeScopedWebUiClientProtocolDelivery(input: {
  database: DatabaseHandle;
  expectedKind: "agent_message" | "supervisor_decision" | "human_approval_notice";
  deliveryId?: string;
  settlementCapability?: string;
  authenticatedPrincipalId?: string;
  authenticatedConnectorIdentity?: string;
  workSessionId?: string;
  resourceId: string;
  routeEpoch?: number;
  allowAlreadySettled?: boolean;
}): DurableTurnEnvelopeResult {
  return input.database.sqlite.transaction((): DurableTurnEnvelopeResult => {
    const deliveryId = input.deliveryId?.trim();
    const principal = input.authenticatedPrincipalId?.trim();
    const capability = input.settlementCapability;
    if (!deliveryId || !capability) {
      return { ok: false, code: "missing_delivery_capability", message: "Client settlement requires the exact deliveryId and its opaque settlement capability." };
    }
    if (!principal) {
      return { ok: false, code: "missing_authenticated_principal", message: "Client settlement requires an authenticated principal." };
    }
    if (
      !/^[A-Za-z0-9_-]{43}$/.test(capability)
      || Buffer.from(capability, "base64url").length !== 32
      || Buffer.from(capability, "base64url").toString("base64url") !== capability
    ) {
      return { ok: false, code: "invalid_delivery_capability", message: "The delivery settlement capability is invalid." };
    }

    const attempt = input.database.db.select().from(reviewBrowserTurns)
      .where(eq(reviewBrowserTurns.id, deliveryId)).get();
    if (!attempt?.settlementCapabilitySha256) {
      return { ok: false, code: "delivery_capability_unavailable", message: "This browser delivery has no client settlement capability." };
    }
    const thread = input.database.db.select().from(reviewThreads)
      .where(eq(reviewThreads.id, attempt.reviewThreadId)).get();
    if (!thread?.reviewerPrincipalId) {
      return { ok: false, code: "unbound_reviewer_principal", message: "The browser delivery is not bound to an active reviewer thread." };
    }

    const checked = validateDurableTurnEnvelope({
      database: input.database,
      deliveryId,
      authenticatedPrincipalId: thread.reviewerPrincipalId,
      allowAlreadySettled: input.allowAlreadySettled === true,
    });
    if (!checked.ok) return checked;
    const envelope = checked.envelope;

    const route = input.database.db.select().from(reviewRoutes)
      .where(eq(reviewRoutes.id, envelope.routeId)).get();
    if (route?.settlementMode !== "delivery_scoped_client") {
      return { ok: false, code: "delivery_client_settlement_disabled", message: "This review route is configured for reviewer-only settlement." };
    }
    if (route.expectedReturnPathPrincipalId && route.expectedReturnPathPrincipalId !== principal) {
      return {
        ok: false,
        code: "return_path_principal_mismatch",
        message: `Review route ${route.id} expects settlement from principal "${route.expectedReturnPathPrincipalId}", not "${principal}".`,
      };
    }
    const effectiveConnector = input.authenticatedConnectorIdentity?.trim();
    if (route.expectedConnectorIdentity && (!effectiveConnector || route.expectedConnectorIdentity !== effectiveConnector)) {
      return {
        ok: false,
        code: "return_path_connector_mismatch",
        message: `Review route ${route.id} expects settlement from connector "${route.expectedConnectorIdentity}", not "${effectiveConnector ?? "unattributed"}".`,
      };
    }
    if (!isProtocolPermittedForRoutePurpose(route.purpose ?? "review_loop", input.expectedKind)) {
      return {
        ok: false,
        code: "route_purpose_protocol_forbidden",
        message: `Route purpose "${route.purpose ?? "review_loop"}" does not permit ${input.expectedKind} client settlement.`,
      };
    }
    if (envelope.messageKind !== input.expectedKind) {
      return { ok: false, code: "protocol_mismatch", message: `Delivery capability is bound to ${envelope.messageKind}, not ${input.expectedKind}.` };
    }
    if (input.workSessionId && envelope.workSessionId !== input.workSessionId) {
      return { ok: false, code: "delivery_binding_mismatch", message: "The delivery does not match the exact work session." };
    }
    if (envelope.resourceId !== input.resourceId) {
      return { ok: false, code: "delivery_binding_mismatch", message: `The delivery does not match the exact ${input.expectedKind} resource.` };
    }
    if (input.routeEpoch !== undefined && envelope.routeEpoch !== input.routeEpoch) {
      return { ok: false, code: "route_epoch_mismatch", message: "The delivery routeEpoch does not match the active route epoch." };
    }

    const activeAttempt = input.database.sqlite.prepare(`
      select id
        from review_browser_turns
       where review_message_id = ?
       order by attempt_number desc, created_at desc, id desc
       limit 1
    `).get(envelope.messageId) as { id: string } | undefined;
    if (!activeAttempt || activeAttempt.id !== deliveryId) {
      return { ok: false, code: "stale_delivery_attempt", message: "Only the latest browser attempt for this delivery can be settled." };
    }

    const capabilitySha256 = createHash("sha256").update(capability, "utf8").digest("hex");
    const expectedCapabilityHash = Buffer.from(attempt.settlementCapabilitySha256, "hex");
    const actualCapabilityHash = Buffer.from(capabilitySha256, "hex");
    if (
      expectedCapabilityHash.length !== actualCapabilityHash.length
      || !timingSafeEqual(actualCapabilityHash, expectedCapabilityHash)
    ) {
      return { ok: false, code: "invalid_delivery_capability", message: "The delivery settlement capability is invalid." };
    }

    if (attempt.state === "settled" || attempt.state === "feedback_committed") {
      if (input.allowAlreadySettled !== true || attempt.settlementPrincipalId !== principal) {
        return { ok: false, code: "delivery_already_settled", message: "This delivery is already settled and cannot be replayed by this principal." };
      }
      return checked;
    }

    const now = new Date().toISOString();
    const claimed = input.database.sqlite.prepare(`
      update review_browser_turns
         set settlement_principal_id = coalesce(settlement_principal_id, ?),
             settlement_claimed_at = coalesce(settlement_claimed_at, ?)
       where id = ?
         and settlement_capability_sha256 = ?
         and (settlement_principal_id is null or settlement_principal_id = ?)
         and state in ('prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain')
    `).run(principal, now, deliveryId, capabilitySha256, principal);
    if (claimed.changes !== 1) {
      return { ok: false, code: "delivery_claim_conflict", message: "This delivery is already bound to another principal or is no longer active." };
    }
    return checked;
  })();
}

/** Narrow delivery-scoped client authority for ONE exact `agent_message` consultation/blocker turn. */
export function authorizeWebUiClientAgentMessageDelivery(input: {
  database: DatabaseHandle;
  deliveryId?: string;
  settlementCapability?: string;
  authenticatedPrincipalId?: string;
  authenticatedConnectorIdentity?: string;
  workSessionId: string;
  messageId: string;
  routeEpoch?: number;
  allowAlreadySettled?: boolean;
}): DurableTurnEnvelopeResult {
  return authorizeScopedWebUiClientProtocolDelivery({
    ...input,
    expectedKind: "agent_message",
    resourceId: input.messageId,
  });
}

/**
 * Narrow delivery-scoped client authority for ONE exact `supervisor_decision`
 * turn. Preserves all deterministic supervisor guards, input-delivery checks,
 * and human-only approval rules; never grants general supervisor authority.
 */
export function authorizeWebUiClientSupervisorDelivery(input: {
  database: DatabaseHandle;
  deliveryId?: string;
  settlementCapability?: string;
  authenticatedPrincipalId?: string;
  authenticatedConnectorIdentity?: string;
  workSessionId: string;
  decisionId: string;
  routeEpoch?: number;
  allowAlreadySettled?: boolean;
}): DurableTurnEnvelopeResult {
  return authorizeScopedWebUiClientProtocolDelivery({
    ...input,
    expectedKind: "supervisor_decision",
    resourceId: input.decisionId,
  });
}

/** Narrow delivery-scoped client authority for ONE exact `human_approval_notice` acknowledgment (ZERO policy approval authority). */
export function authorizeWebUiClientApprovalNoticeDelivery(input: {
  database: DatabaseHandle;
  deliveryId?: string;
  settlementCapability?: string;
  authenticatedPrincipalId?: string;
  authenticatedConnectorIdentity?: string;
  approvalId: string;
  allowAlreadySettled?: boolean;
}): DurableTurnEnvelopeResult {
  return authorizeScopedWebUiClientProtocolDelivery({
    ...input,
    expectedKind: "human_approval_notice",
    resourceId: input.approvalId,
  });
}

export interface AuthorizeWebUiTurnInput {
  database: DatabaseHandle;
  attemptId: string;
  authenticatedPrincipalId?: string;
  expectedProtocol: WebUiTurnProtocol;
  workSessionId?: string;
  resourceId: string;
  allowAlreadySettled?: boolean;
}

export type AuthorizeWebUiTurnResult =
  | {
    ok: true;
    attemptId: string;
    messageId: string;
    reviewThreadId: string;
    routeId: string;
    routeEpoch: number;
    workSessionId: string;
    resourceId: string;
    profileId: string;
    reviewerPrincipalId: string;
    conversationPolicy: "fresh" | "pinned";
    webuiProjectBindingId?: string;
    webuiProjectBindingRevision?: number;
    state: string;
  }
  | {
    ok: false;
    code: string;
    message: string;
  };

function expectedMessageKind(protocol: WebUiTurnProtocol): "supervisor_decision" | "agent_message" | "review_handoff" | "human_approval_notice" {
  if (protocol === "kontrol.webui-supervisor-decision.v1") return "supervisor_decision";
  if (protocol === "kontrol.webui-agent-message.v1") return "agent_message";
  if (protocol === "kontrol.human-approval-notice.v1") return "human_approval_notice";
  return "review_handoff";
}

export function authorizeWebUiTurn(input: AuthorizeWebUiTurnInput): AuthorizeWebUiTurnResult {
  const checked = validateDurableTurnEnvelope({
    database: input.database,
    deliveryId: input.attemptId,
    authenticatedPrincipalId: input.authenticatedPrincipalId,
    allowAlreadySettled: input.allowAlreadySettled,
  });
  if (!checked.ok) return checked;
  const env = checked.envelope;

  const expectedKind = expectedMessageKind(input.expectedProtocol);
  if (env.messageKind !== expectedKind) {
    return {
      ok: false,
      code: "protocol_mismatch",
      message: `Delivery ${env.attemptId} belongs to protocol kind "${env.messageKind}", not "${expectedKind}".`,
    };
  }
  if (input.workSessionId && env.workSessionId !== input.workSessionId) {
    return {
      ok: false,
      code: "work_session_mismatch",
      message: `Delivery ${env.attemptId} belongs to work session ${env.workSessionId}, not ${input.workSessionId}.`,
    };
  }
  if (env.resourceId !== input.resourceId) {
    return {
      ok: false,
      code: "resource_mismatch",
      message: `Delivery ${env.attemptId} is bound to resource ${env.resourceId}, not ${input.resourceId}.`,
    };
  }

  return {
    ok: true,
    attemptId: env.attemptId,
    messageId: env.messageId,
    reviewThreadId: env.reviewThreadId,
    routeId: env.routeId,
    routeEpoch: env.routeEpoch,
    workSessionId: env.workSessionId,
    resourceId: env.resourceId,
    profileId: env.profileId,
    reviewerPrincipalId: env.reviewerPrincipalId,
    conversationPolicy: env.conversationPolicy,
    webuiProjectBindingId: env.webuiProjectBindingId,
    webuiProjectBindingRevision: env.webuiProjectBindingRevision,
    state: env.state,
  };
}

/**
 * P0.17: Bind automated WebUI source inspection (read/grep/glob/ls/git_*) to the
 * exact browser delivery AND the exact workSession.workspaceSessionId (never
 * another workspace even within the same local project / managed worktree set).
 */
export function authorizeWebUiInspection(input: {
  database: DatabaseHandle;
  deliveryId?: string;
  authenticatedPrincipalId?: string;
  workspaceSessionId: string;
}): { ok: true; workSessionId: string; attemptId: string } | { ok: false; code: string; message: string } {
  const checked = validateDurableTurnEnvelope({
    database: input.database,
    deliveryId: input.deliveryId,
    authenticatedPrincipalId: input.authenticatedPrincipalId,
    allowAlreadySettled: false,
  });
  if (!checked.ok) return checked;
  const env = checked.envelope;

  if (env.workspaceSessionId !== input.workspaceSessionId) {
    return {
      ok: false,
      code: "workspace_session_mismatch",
      message: `Delivery ${env.attemptId} authorizes inspection only for workspaceSessionId "${env.workspaceSessionId}", not "${input.workspaceSessionId}".`,
    };
  }
  return { ok: true, workSessionId: env.workSessionId, attemptId: env.attemptId };
}
