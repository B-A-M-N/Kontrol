/**
 * McpAppDispatchValidation — pre-dispatch validation for existing mcp_app
 * review routes, extracted from dispatch-validation.ts (decomposition
 * ratchet). mcp_app is the interactive MCP-host delivery path: it requires
 * an actionable authenticated reviewer context, rejects the automated
 * webui-reviewer principal, honors pinned-conversation context binding, and
 * never satisfies unattended activation modes.
 */
import type { ReviewRoute } from "../review-handoff/route-store.js";
import type { ReviewThread } from "../review-thread/thread-store.js";
import { isActionableReviewerContext } from "./defaults.js";
import type { RequiredActivationMode } from "../reviewer-invocation/types.js";

export type McpAppDispatchValidation<TRoute extends ReviewRoute, TThread extends ReviewThread> =
  | { ok: true; route: TRoute; thread: TThread }
  | { ok: false; code: string; message: string };

export function validateExistingMcpAppRouteForDispatch<TRoute extends ReviewRoute, TThread extends ReviewThread>(input: {
  route: TRoute;
  thread: TThread;
  expectedReviewerContextId?: string;
  requiredActivationMode?: RequiredActivationMode;
}): McpAppDispatchValidation<TRoute, TThread> {
  const { route, thread } = input;
  if (
    input.requiredActivationMode
    && input.requiredActivationMode !== "interactive"
    && input.requiredActivationMode !== "notification_only"
  ) {
    return {
      ok: false,
      code: "unattended_reviewer_activation_unavailable",
      message: `Workflow requires "${input.requiredActivationMode}" reviewer activation, but existing route ${route.id} uses interactive-only mcp_app transport.`,
    };
  }
  if (!thread.reviewerPrincipalId?.trim() || !isActionableReviewerContext(thread.reviewerContextId)) {
    return {
      ok: false,
      code: "mcp_app_reviewer_context_required",
      message: `Existing mcp_app review thread ${thread.id} lacks an actionable authenticated reviewer principal/context.`,
    };
  }
  if (thread.reviewerPrincipalId === "webui-reviewer") {
    return {
      ok: false,
      code: "review_thread_transport_mismatch",
      message: `Existing mcp_app review route ${route.id} is bound to automated principal "webui-reviewer" instead of an interactive reviewer.`,
    };
  }
  if (input.expectedReviewerContextId && isActionableReviewerContext(input.expectedReviewerContextId)) {
    if (route.mode === "pinned_conversation" && thread.reviewerContextId !== input.expectedReviewerContextId) {
      return {
        ok: false,
        code: "mcp_app_reviewer_context_mismatch",
        message: `Existing pinned mcp_app review thread ${thread.id} is bound to a different reviewer context.`,
      };
    }
  }
  return { ok: true, route, thread };
}
