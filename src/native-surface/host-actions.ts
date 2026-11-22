/**
 * Upstream v3 `HostAction` + Kontrol-namespaced host-action parser and
 * semantic translator.
 *
 * Security & authority invariants:
 * - Fail closed on ANY conflicting outer vs nested `sessionId` or `workspaceId`
 *   (`native_surface_session_context_mismatch` /
 *   `native_surface_workspace_context_mismatch`). Never silently override an
 *   outer authority context with a nested ID.
 * - Preserves `expectedAgent` on agent-directed actions so server execution
 *   verifies it against the exact current bound execution target (post-handoff).
 * - `prompt` / `tui.submit_prompt` routes replies targeting `messageId` to
 *   `resolve_agent_message` and untargeted text to `agent_prompt` (exact-worker
 *   prompt/resume delivery — NEVER a passive note and NEVER a review verdict).
 * - `kontrol.reviewer.note` explicitly represents a passive durable note
 *   (`post_reviewer_message`).
 * - `cancel_permission` / `tui.cancel_permission` maps to `approval_cancel`
 *   (`status: "cancelled"`, no option, no deny effect, no grant) — NEVER denial.
 * - `cancel` / `tui.cancel_turn` fails closed (`unsupported_host_action`) so
 *   Ctrl-X never destroys a durable work session.
 */
import { z } from "zod/v4";

export const nativeSurfaceHostActionInputSchema = z.object({
  action: z.string().min(1),
  agent: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  session_id: z.string().min(1).optional(),
  requestId: z.union([z.string(), z.number().int(), z.null()]).optional(),
  // Upstream v3 `prompt` / `tui.submit_prompt` fields
  text: z.string().optional(),
  blocks: z.array(z.record(z.string(), z.unknown())).optional(),
  // Optional Kontrol routing metadata for prompt/message actions
  title: z.string().optional(),
  messageId: z.string().min(1).optional(),
  // Upstream v3 permission fields (`respond` / `tui.select_permission` / `deny_permission` / `cancel_permission`)
  permissionId: z.string().min(1).optional(),
  approvalId: z.string().min(1).optional(),
  optionId: z.string().min(1).nullable().optional(),
  optionIndex: z.number().int().min(1).optional(),
  // Approval presentation & acknowledgement authority fields
  workspaceId: z.string().min(1).optional(),
  reviewerContextId: z.string().min(1).max(300).optional(),
  uiGeneration: z.string().min(1).max(300).optional(),
  deliveryCorrelationId: z.string().min(1).max(300).optional(),
  presentationCorrelationId: z.string().min(1).max(300).optional(),
  scope: z.enum(["once", "work_session", "workspace"]).optional(),
  reason: z.string().optional(),
  // Kontrol-namespaced review verdict fields (`kontrol.review.feedback`)
  submissionId: z.string().min(1).optional(),
  diffSha256: z.string().min(1).optional(),
  reviewEpoch: z.number().int().min(1).optional(),
  verdict: z.enum(["approve", "changes_requested", "reject"]).optional(),
  comments: z.string().optional(),
  requiredActions: z.array(z.string()).optional(),
  allowedNextActions: z.array(z.string()).optional(),
  acceptIncompleteCoverage: z.boolean().optional(),
  // Upstream v3 mode/config fields (recognized so unsupported errors are precise)
  modeId: z.string().optional(),
  configId: z.string().optional(),
  value: z.union([z.string(), z.boolean()]).optional(),
  modelId: z.string().optional(),
  // Optional nested payload bag for callers that supply Kontrol metadata inside `payload`
  payload: z.record(z.string(), z.unknown()).optional(),
});

export type NativeSurfaceHostActionInput = z.infer<typeof nativeSurfaceHostActionInputSchema>;

export type HostActionFailureCode =
  | "invalid_host_action"
  | "unsupported_host_action"
  | "native_surface_session_context_mismatch"
  | "native_surface_workspace_context_mismatch";

export type ParsedNativeSurfaceHostCommand =
  | {
      supported: true;
      authority: "kontrol";
      kind: "agent_prompt";
      sessionId: string;
      workspaceId?: string;
      expectedAgent?: string;
      text: string;
    }
  | {
      supported: true;
      authority: "kontrol";
      kind: "post_reviewer_message";
      sessionId: string;
      workspaceId?: string;
      expectedAgent?: string;
      title?: string;
      body: string;
    }
  | {
      supported: true;
      authority: "kontrol";
      kind: "resolve_agent_message";
      sessionId: string;
      workspaceId?: string;
      expectedAgent?: string;
      messageId: string;
      reply: string;
    }
  | {
      supported: true;
      authority: "kontrol";
      kind: "review_feedback";
      sessionId: string;
      workspaceId?: string;
      expectedAgent?: string;
      submissionId: string;
      diffSha256: string;
      reviewEpoch: number;
      verdict: "approve" | "changes_requested" | "reject";
      comments: string;
      requiredActions?: string[];
      allowedNextActions?: string[];
      acceptIncompleteCoverage?: boolean;
    }
  | {
      supported: true;
      authority: "kontrol";
      kind: "approval_present";
      sessionId?: string;
      approvalId: string;
      workspaceId: string;
      reviewerContextId: string;
      uiGeneration: string;
      deliveryCorrelationId: string;
    }
  | {
      supported: true;
      authority: "kontrol";
      kind: "approval_acknowledge";
      sessionId?: string;
      approvalId: string;
      workspaceId: string;
      reviewerContextId: string;
      uiGeneration: string;
      deliveryCorrelationId: string;
      presentationCorrelationId: string;
    }
  | {
      supported: true;
      authority: "kontrol";
      kind: "approval_decide";
      sessionId?: string;
      approvalId: string;
      decision?: string;
      optionIndex?: number;
      scope?: "once" | "work_session" | "workspace";
      reason?: string;
      workspaceId?: string;
      uiGeneration?: string;
      deliveryCorrelationId?: string;
      presentationCorrelationId?: string;
    }
  | {
      supported: true;
      authority: "kontrol";
      kind: "approval_cancel";
      sessionId?: string;
      approvalId: string;
      reason?: string;
      workspaceId?: string;
      uiGeneration?: string;
      deliveryCorrelationId?: string;
      presentationCorrelationId?: string;
    }
  | {
      supported: false;
      authority: "kontrol";
      code: HostActionFailureCode;
      reason: string;
    };

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractPromptText(input: NativeSurfaceHostActionInput): string | undefined {
  const payload = input.payload ?? {};
  const direct = nonEmptyString(input.text) ?? nonEmptyString(payload.text) ?? nonEmptyString(payload.prompt) ?? nonEmptyString(payload.body);
  if (direct) return direct;
  const blocks = input.blocks ?? (Array.isArray(payload.blocks) ? payload.blocks : undefined);
  if (Array.isArray(blocks)) {
    const parts: string[] = [];
    for (const block of blocks) {
      if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
        const t = (block as { text?: unknown }).text;
        if (typeof t === "string" && t.length > 0) parts.push(t);
      }
    }
    const joined = parts.join("").trim();
    if (joined.length > 0) return joined;
  }
  return undefined;
}

/**
 * Parse an upstream v3 `HostAction` (or Kontrol-namespaced extension) into a
 * strongly-typed Kontrol control-plane command, failing closed on any
 * conflicting outer/nested session or workspace identity.
 */
export function translateNativeSurfaceHostAction(
  rawAction: NativeSurfaceHostActionInput,
  context: { workSessionId?: string; workspaceId?: string } = {},
): ParsedNativeSurfaceHostCommand {
  const payload = rawAction.payload ?? {};

  // Consistency validation (NEVER precedence override!): every supplied
  // session ID and workspace ID across outer context and nested payload must
  // agree, or the host action fails closed with zero side effects.
  const suppliedSessionIds = [
    nonEmptyString(context.workSessionId),
    nonEmptyString(rawAction.sessionId),
    nonEmptyString(rawAction.session_id),
    nonEmptyString(payload.sessionId),
    nonEmptyString(payload.session_id),
    nonEmptyString(payload.workSessionId),
  ].filter((id): id is string => Boolean(id));
  if (new Set(suppliedSessionIds).size > 1) {
    return {
      supported: false,
      authority: "kontrol",
      code: "native_surface_session_context_mismatch",
      reason: `Conflicting work session IDs supplied across outer context and hostAction (${[...new Set(suppliedSessionIds)].join(" vs ")}).`,
    };
  }
  const resolvedSessionId = suppliedSessionIds[0];

  const suppliedWorkspaceIds = [
    nonEmptyString(context.workspaceId),
    nonEmptyString(rawAction.workspaceId),
    nonEmptyString(payload.workspaceId),
    nonEmptyString(payload.workspaceSessionId),
  ].filter((id): id is string => Boolean(id));
  if (new Set(suppliedWorkspaceIds).size > 1) {
    return {
      supported: false,
      authority: "kontrol",
      code: "native_surface_workspace_context_mismatch",
      reason: `Conflicting workspace IDs supplied across outer context and hostAction (${[...new Set(suppliedWorkspaceIds)].join(" vs ")}).`,
    };
  }
  const resolvedWorkspaceId = suppliedWorkspaceIds[0];
  const expectedAgent = nonEmptyString(rawAction.agent) ?? nonEmptyString(payload.agent);

  switch (rawAction.action) {
    case "kontrol.message.reply": {
      if (!resolvedSessionId) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: "kontrol.message.reply requires an exact work sessionId.",
        };
      }
      const messageId = nonEmptyString(rawAction.messageId) ?? nonEmptyString(payload.messageId);
      if (!messageId) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: "kontrol.message.reply requires an explicit messageId.",
        };
      }
      const text = extractPromptText(rawAction);
      if (!text) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: "kontrol.message.reply requires non-empty text or text blocks.",
        };
      }
      return {
        supported: true,
        authority: "kontrol",
        kind: "resolve_agent_message",
        sessionId: resolvedSessionId,
        ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
        ...(expectedAgent ? { expectedAgent } : {}),
        messageId,
        reply: text,
      };
    }

    case "prompt":
    case "tui.submit_prompt": {
      if (!resolvedSessionId) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: `${rawAction.action} requires an exact work sessionId.`,
        };
      }
      const text = extractPromptText(rawAction);
      if (!text) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: `${rawAction.action} requires non-empty text or text blocks.`,
        };
      }
      const messageId = nonEmptyString(rawAction.messageId) ?? nonEmptyString(payload.messageId);
      if (messageId) {
        return {
          supported: true,
          authority: "kontrol",
          kind: "resolve_agent_message",
          sessionId: resolvedSessionId,
          ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
          ...(expectedAgent ? { expectedAgent } : {}),
          messageId,
          reply: text,
        };
      }
      return {
        supported: true,
        authority: "kontrol",
        kind: "agent_prompt",
        sessionId: resolvedSessionId,
        ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
        ...(expectedAgent ? { expectedAgent } : {}),
        text,
      };
    }

    case "kontrol.reviewer.note": {
      if (!resolvedSessionId) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: "kontrol.reviewer.note requires an exact work sessionId.",
        };
      }
      const text = extractPromptText(rawAction);
      if (!text) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: "kontrol.reviewer.note requires non-empty text or body.",
        };
      }
      const title = nonEmptyString(rawAction.title) ?? nonEmptyString(payload.title);
      return {
        supported: true,
        authority: "kontrol",
        kind: "post_reviewer_message",
        sessionId: resolvedSessionId,
        ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
        ...(expectedAgent ? { expectedAgent } : {}),
        ...(title ? { title } : {}),
        body: text,
      };
    }

    case "kontrol.review.feedback": {
      if (!resolvedSessionId) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: "kontrol.review.feedback requires an exact work sessionId.",
        };
      }
      const submissionId = nonEmptyString(rawAction.submissionId) ?? nonEmptyString(payload.submissionId);
      const diffSha256 = nonEmptyString(rawAction.diffSha256) ?? nonEmptyString(payload.diffSha256);
      const reviewEpoch = typeof rawAction.reviewEpoch === "number"
        ? rawAction.reviewEpoch
        : typeof payload.reviewEpoch === "number"
          ? payload.reviewEpoch
          : undefined;
      const verdict = rawAction.verdict
        ?? (payload.verdict === "approve" || payload.verdict === "changes_requested" || payload.verdict === "reject"
          ? payload.verdict
          : undefined);
      const comments = nonEmptyString(rawAction.comments) ?? nonEmptyString(payload.comments) ?? "";
      if (!submissionId || !diffSha256 || !reviewEpoch || !Number.isInteger(reviewEpoch) || reviewEpoch < 1 || !verdict) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: "kontrol.review.feedback requires exact submissionId, diffSha256, integer reviewEpoch >= 1, and verdict (approve|changes_requested|reject).",
        };
      }
      return {
        supported: true,
        authority: "kontrol",
        kind: "review_feedback",
        sessionId: resolvedSessionId,
        ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
        ...(expectedAgent ? { expectedAgent } : {}),
        submissionId,
        diffSha256,
        reviewEpoch,
        verdict,
        comments,
        ...(Array.isArray(rawAction.requiredActions) ? { requiredActions: rawAction.requiredActions } : {}),
        ...(Array.isArray(rawAction.allowedNextActions) ? { allowedNextActions: rawAction.allowedNextActions } : {}),
        ...(rawAction.acceptIncompleteCoverage === true ? { acceptIncompleteCoverage: true } : {}),
      };
    }

    case "kontrol.approval.present": {
      const approvalId =
        nonEmptyString(rawAction.approvalId)
        ?? nonEmptyString(rawAction.permissionId)
        ?? nonEmptyString(payload.approvalId);
      const reviewerContextId = nonEmptyString(rawAction.reviewerContextId) ?? nonEmptyString(payload.reviewerContextId);
      const uiGeneration = nonEmptyString(rawAction.uiGeneration) ?? nonEmptyString(payload.uiGeneration);
      const deliveryCorrelationId =
        nonEmptyString(rawAction.deliveryCorrelationId) ?? nonEmptyString(payload.deliveryCorrelationId);
      if (!approvalId || !resolvedWorkspaceId || !reviewerContextId || !uiGeneration || !deliveryCorrelationId) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: "kontrol.approval.present requires approvalId/permissionId, workspaceId, reviewerContextId, uiGeneration, and deliveryCorrelationId.",
        };
      }
      return {
        supported: true,
        authority: "kontrol",
        kind: "approval_present",
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        approvalId,
        workspaceId: resolvedWorkspaceId,
        reviewerContextId,
        uiGeneration,
        deliveryCorrelationId,
      };
    }

    case "kontrol.approval.acknowledge": {
      const approvalId =
        nonEmptyString(rawAction.approvalId)
        ?? nonEmptyString(rawAction.permissionId)
        ?? nonEmptyString(payload.approvalId);
      const reviewerContextId = nonEmptyString(rawAction.reviewerContextId) ?? nonEmptyString(payload.reviewerContextId);
      const uiGeneration = nonEmptyString(rawAction.uiGeneration) ?? nonEmptyString(payload.uiGeneration);
      const deliveryCorrelationId =
        nonEmptyString(rawAction.deliveryCorrelationId) ?? nonEmptyString(payload.deliveryCorrelationId);
      const presentationCorrelationId =
        nonEmptyString(rawAction.presentationCorrelationId) ?? nonEmptyString(payload.presentationCorrelationId);
      if (
        !approvalId
        || !resolvedWorkspaceId
        || !reviewerContextId
        || !uiGeneration
        || !deliveryCorrelationId
        || !presentationCorrelationId
      ) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: "kontrol.approval.acknowledge requires approvalId/permissionId, workspaceId, reviewerContextId, uiGeneration, deliveryCorrelationId, and presentationCorrelationId.",
        };
      }
      return {
        supported: true,
        authority: "kontrol",
        kind: "approval_acknowledge",
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        approvalId,
        workspaceId: resolvedWorkspaceId,
        reviewerContextId,
        uiGeneration,
        deliveryCorrelationId,
        presentationCorrelationId,
      };
    }

    case "respond":
    case "tui.select_permission": {
      const approvalId =
        nonEmptyString(rawAction.permissionId)
        ?? nonEmptyString(rawAction.approvalId)
        ?? nonEmptyString(payload.permissionId)
        ?? nonEmptyString(payload.approvalId)
        ?? nonEmptyString(payload.request_id);
      const optionId =
        nonEmptyString(rawAction.optionId)
        ?? nonEmptyString(payload.optionId)
        ?? nonEmptyString(payload.option_id)
        ?? nonEmptyString(payload.decision);
      const optionIndex = typeof rawAction.optionIndex === "number"
        ? rawAction.optionIndex
        : typeof payload.optionIndex === "number"
          ? payload.optionIndex
          : undefined;
      if (!approvalId || (!optionId && (!optionIndex || !Number.isInteger(optionIndex) || optionIndex < 1))) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: `${rawAction.action} requires permissionId/approvalId and either optionId or optionIndex >= 1.`,
        };
      }
      const uiGeneration = nonEmptyString(rawAction.uiGeneration) ?? nonEmptyString(payload.uiGeneration);
      const deliveryCorrelationId =
        nonEmptyString(rawAction.deliveryCorrelationId) ?? nonEmptyString(payload.deliveryCorrelationId);
      const presentationCorrelationId =
        nonEmptyString(rawAction.presentationCorrelationId) ?? nonEmptyString(payload.presentationCorrelationId);
      const reason = nonEmptyString(rawAction.reason) ?? nonEmptyString(payload.reason);
      return {
        supported: true,
        authority: "kontrol",
        kind: "approval_decide",
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        approvalId,
        ...(optionId ? { decision: optionId } : {}),
        ...(optionIndex !== undefined ? { optionIndex } : {}),
        ...(rawAction.scope ? { scope: rawAction.scope } : {}),
        ...(reason ? { reason } : {}),
        ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
        ...(uiGeneration ? { uiGeneration } : {}),
        ...(deliveryCorrelationId ? { deliveryCorrelationId } : {}),
        ...(presentationCorrelationId ? { presentationCorrelationId } : {}),
      };
    }

    case "deny_permission":
    case "tui.deny_permission": {
      const approvalId =
        nonEmptyString(rawAction.permissionId)
        ?? nonEmptyString(rawAction.approvalId)
        ?? nonEmptyString(payload.permissionId)
        ?? nonEmptyString(payload.approvalId)
        ?? nonEmptyString(payload.request_id);
      if (!approvalId) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: `${rawAction.action} requires permissionId/approvalId.`,
        };
      }
      const uiGeneration = nonEmptyString(rawAction.uiGeneration) ?? nonEmptyString(payload.uiGeneration);
      const deliveryCorrelationId =
        nonEmptyString(rawAction.deliveryCorrelationId) ?? nonEmptyString(payload.deliveryCorrelationId);
      const presentationCorrelationId =
        nonEmptyString(rawAction.presentationCorrelationId) ?? nonEmptyString(payload.presentationCorrelationId);
      const reason = nonEmptyString(rawAction.reason) ?? nonEmptyString(payload.reason);
      return {
        supported: true,
        authority: "kontrol",
        kind: "approval_decide",
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        approvalId,
        decision: "deny",
        ...(reason ? { reason } : {}),
        ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
        ...(uiGeneration ? { uiGeneration } : {}),
        ...(deliveryCorrelationId ? { deliveryCorrelationId } : {}),
        ...(presentationCorrelationId ? { presentationCorrelationId } : {}),
      };
    }

    case "cancel_permission":
    case "tui.cancel_permission": {
      const approvalId =
        nonEmptyString(rawAction.permissionId)
        ?? nonEmptyString(rawAction.approvalId)
        ?? nonEmptyString(payload.permissionId)
        ?? nonEmptyString(payload.approvalId)
        ?? nonEmptyString(payload.request_id);
      if (!approvalId) {
        return {
          supported: false,
          authority: "kontrol",
          code: "invalid_host_action",
          reason: `${rawAction.action} requires permissionId/approvalId.`,
        };
      }
      const uiGeneration = nonEmptyString(rawAction.uiGeneration) ?? nonEmptyString(payload.uiGeneration);
      const deliveryCorrelationId =
        nonEmptyString(rawAction.deliveryCorrelationId) ?? nonEmptyString(payload.deliveryCorrelationId);
      const presentationCorrelationId =
        nonEmptyString(rawAction.presentationCorrelationId) ?? nonEmptyString(payload.presentationCorrelationId);
      const reason = nonEmptyString(rawAction.reason) ?? nonEmptyString(payload.reason);
      return {
        supported: true,
        authority: "kontrol",
        kind: "approval_cancel",
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        approvalId,
        ...(reason ? { reason } : {}),
        ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
        ...(uiGeneration ? { uiGeneration } : {}),
        ...(deliveryCorrelationId ? { deliveryCorrelationId } : {}),
        ...(presentationCorrelationId ? { presentationCorrelationId } : {}),
      };
    }

    case "cancel":
    case "tui.cancel_turn":
      return {
        supported: false,
        authority: "kontrol",
        code: "unsupported_host_action",
        reason: "Turn-only cancellation is not supported through the native-surface host action channel; Kontrol will not silently destroy a durable work session. Use cancel_work_session explicitly to abandon the work session.",
      };

    default:
      return {
        supported: false,
        authority: "kontrol",
        code: "unsupported_host_action",
        reason: `Host action "${rawAction.action}" is controlled by Kontrol work-session lifecycle rather than direct ACP transport.`,
      };
  }
}
