/**
 * Upstream v3 `HostAction` + Kontrol-namespaced host-action parser and
 * semantic translator.
 *
 * Accepts the real upstream `acp-native-surface` v3 HostAction shape
 * (`schema/host-action.schema.json`: top-level `action`, `agent`, `text`,
 * `blocks`, `permissionId`, `optionId`, `optionIndex`, `requestId`, etc.)
 * along with explicit Kontrol-namespaced extensions:
 * - `kontrol.approval.present`     -> ApprovalPresentationStore.reportPresentation
 * - `kontrol.approval.acknowledge` -> ApprovalPresentationStore.acknowledgePresentation
 * - `kontrol.review.feedback`      -> ReviewWorkflowService.provideFeedback
 *
 * Safety invariants:
 * - `prompt` / `tui.submit_prompt` NEVER becomes a review verdict. Ordinary
 *   text routes to `post_reviewer_message`; answers targeting an open
 *   clarification/blocker (`messageId`) route to `resolve_agent_message` with
 *   exact `sessionId + messageId`.
 * - `cancel` / `tui.cancel_turn` NEVER calls `cancel_work_session` (which
 *   abandons the entire durable work session); it returns unsupported.
 * - Approval decisions preserve the full `ApprovalPresentationStore`
 *   correlation chain (`workspaceId`, `uiGeneration`, `deliveryCorrelationId`,
 *   `presentationCorrelationId`).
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
  // Upstream v3 permission fields (`respond` / `tui.select_permission` / `deny_permission`)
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

export type ParsedNativeSurfaceHostCommand =
  | {
      supported: true;
      authority: "kontrol";
      kind: "post_reviewer_message";
      sessionId: string;
      title?: string;
      body: string;
    }
  | {
      supported: true;
      authority: "kontrol";
      kind: "resolve_agent_message";
      sessionId: string;
      messageId: string;
      reply: string;
    }
  | {
      supported: true;
      authority: "kontrol";
      kind: "review_feedback";
      sessionId: string;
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
      supported: false;
      authority: "kontrol";
      code: "invalid_host_action" | "unsupported_host_action";
      reason: string;
    };

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractPromptText(input: NativeSurfaceHostActionInput): string | undefined {
  const payload = input.payload ?? {};
  const direct = nonEmptyString(input.text) ?? nonEmptyString(payload.text) ?? nonEmptyString(payload.prompt);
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
 * strongly-typed Kontrol control-plane command.
 */
export function translateNativeSurfaceHostAction(
  rawAction: NativeSurfaceHostActionInput,
  context: { workSessionId?: string; workspaceId?: string } = {},
): ParsedNativeSurfaceHostCommand {
  const payload = rawAction.payload ?? {};
  const resolvedSessionId =
    nonEmptyString(rawAction.sessionId)
    ?? nonEmptyString(rawAction.session_id)
    ?? nonEmptyString(payload.sessionId)
    ?? nonEmptyString(context.workSessionId);

  switch (rawAction.action) {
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
          messageId,
          reply: text,
        };
      }
      const title = nonEmptyString(rawAction.title) ?? nonEmptyString(payload.title);
      return {
        supported: true,
        authority: "kontrol",
        kind: "post_reviewer_message",
        sessionId: resolvedSessionId,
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
      const workspaceId =
        nonEmptyString(rawAction.workspaceId)
        ?? nonEmptyString(payload.workspaceId)
        ?? nonEmptyString(context.workspaceId);
      const reviewerContextId = nonEmptyString(rawAction.reviewerContextId) ?? nonEmptyString(payload.reviewerContextId);
      const uiGeneration = nonEmptyString(rawAction.uiGeneration) ?? nonEmptyString(payload.uiGeneration);
      const deliveryCorrelationId =
        nonEmptyString(rawAction.deliveryCorrelationId) ?? nonEmptyString(payload.deliveryCorrelationId);
      if (!approvalId || !workspaceId || !reviewerContextId || !uiGeneration || !deliveryCorrelationId) {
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
        approvalId,
        workspaceId,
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
      const workspaceId =
        nonEmptyString(rawAction.workspaceId)
        ?? nonEmptyString(payload.workspaceId)
        ?? nonEmptyString(context.workspaceId);
      const reviewerContextId = nonEmptyString(rawAction.reviewerContextId) ?? nonEmptyString(payload.reviewerContextId);
      const uiGeneration = nonEmptyString(rawAction.uiGeneration) ?? nonEmptyString(payload.uiGeneration);
      const deliveryCorrelationId =
        nonEmptyString(rawAction.deliveryCorrelationId) ?? nonEmptyString(payload.deliveryCorrelationId);
      const presentationCorrelationId =
        nonEmptyString(rawAction.presentationCorrelationId) ?? nonEmptyString(payload.presentationCorrelationId);
      if (
        !approvalId
        || !workspaceId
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
        approvalId,
        workspaceId,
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
      const workspaceId =
        nonEmptyString(rawAction.workspaceId)
        ?? nonEmptyString(payload.workspaceId)
        ?? nonEmptyString(context.workspaceId);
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
        approvalId,
        ...(optionId ? { decision: optionId } : {}),
        ...(optionIndex !== undefined ? { optionIndex } : {}),
        ...(rawAction.scope ? { scope: rawAction.scope } : {}),
        ...(reason ? { reason } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(uiGeneration ? { uiGeneration } : {}),
        ...(deliveryCorrelationId ? { deliveryCorrelationId } : {}),
        ...(presentationCorrelationId ? { presentationCorrelationId } : {}),
      };
    }

    case "deny_permission":
    case "tui.deny_permission":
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
      const workspaceId =
        nonEmptyString(rawAction.workspaceId)
        ?? nonEmptyString(payload.workspaceId)
        ?? nonEmptyString(context.workspaceId);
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
        approvalId,
        decision: "deny",
        ...(reason ? { reason } : {}),
        ...(workspaceId ? { workspaceId } : {}),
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
