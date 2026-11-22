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
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  reviewBrowserProfiles,
  reviewBrowserTurns,
  reviewRoutes,
  reviewThreadMessages,
  reviewThreads,
  workSessions,
} from "../db/schema.js";
import type { WebUiTurnProtocol } from "../review-thread/reviewer-job-store.js";
import { validateRouteProjectBinding } from "../webui-projects/validation.js";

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
