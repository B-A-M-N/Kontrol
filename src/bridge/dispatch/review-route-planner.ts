/**
 * ReviewRoutePlanner — single authority that plans the durable review route
 * BEFORE creating a work session or dispatching a coding worker.
 *
 * Consumes `resolveReviewContextForWorkspace` (`src/webui/review-context-resolver.ts`)
 * so no other module independently chooses project binding, provider,
 * conversation mode, or binding revision.
 */
import type { BridgeConfig } from "../context.js";
import {
  livePrincipalId,
  reviewClaimContextId,
  reviewOwnerContextId,
} from "../shared.js";
import type {
  WebUiConversationMode,
  WebUiProjectProvider,
  WebUiReviewBootstrapPlan,
} from "../../webui-projects/types.js";
import { resolveReviewContextForWorkspace } from "../../webui/review-context-resolver.js";

export interface DispatchReviewOptions {
  transport?: "mcp_app" | "native_cdp" | "manual";
  provider?: WebUiProjectProvider;
  conversationMode?: WebUiConversationMode;
  maxRounds?: number;
  pinnedTargetId?: string;
}

export type PreparedReviewRoutePlan =
  | {
    kind: "existing";
    routeId: string;
    deliveryTransport: "mcp_app" | "native_cdp" | "manual";
    threadId?: string;
    webuiProvider?: string;
    webuiProjectBindingId?: string;
    webuiProjectBindingRevision?: number;
  }
  | {
    kind: "native_cdp";
    bootstrapPlan: WebUiReviewBootstrapPlan;
    maxRounds: number;
  }
  | {
    kind: "mcp_app";
    mode: WebUiConversationMode;
    maxRounds: number;
    ownerPrincipalId: string;
    ownerContextId: string;
    reviewerContextId: string;
    requireReviewerContext: boolean;
    pinnedConversationId?: string;
  }
  | {
    kind: "manual";
    mode: WebUiConversationMode;
    maxRounds: number;
    ownerPrincipalId: string;
    ownerContextId: string;
  };

export async function prepareReviewRoute(
  config: BridgeConfig,
  input: {
    workspaceSessionId: string;
    existingWorkSessionId?: string;
    review?: DispatchReviewOptions;
    reviewRouteRequired: boolean;
  },
): Promise<
  | { ok: true; plan?: PreparedReviewRoutePlan }
  | { ok: false; code: string; message: string }
> {
  const existingRoute = input.existingWorkSessionId
    ? config.reviewRoutes?.getRouteBySession(input.existingWorkSessionId)
    : undefined;
  if (existingRoute && existingRoute.status === "active" && !input.review) {
    const existingThread = config.reviewThreads?.getForRoute(existingRoute.id, existingRoute.routeEpoch);
    return {
      ok: true,
      plan: {
        kind: "existing",
        routeId: existingRoute.id,
        deliveryTransport: existingRoute.deliveryTransport,
        threadId: existingThread?.id,
        webuiProvider: existingRoute.webuiProvider,
        webuiProjectBindingId: existingRoute.webuiProjectBindingId,
        webuiProjectBindingRevision: existingRoute.webuiProjectBindingRevision,
      },
    };
  }

  if (!input.review && !input.reviewRouteRequired) {
    return { ok: true, plan: undefined };
  }

  if (!config.reviewRoutes) {
    return {
      ok: false,
      code: "review_routing_unavailable",
      message: "Reviewed dispatch requires durable review routing, but ReviewRouteStore is not configured on this server.",
    };
  }

  const operatorPrincipalId = livePrincipalId(config) ?? config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
  const ownerContextId = reviewOwnerContextId(config);
  const requestedTransport = input.review?.transport;
  const maxRounds = input.review?.maxRounds ?? 5;

  if (requestedTransport === "native_cdp") {
    if (!config.webuiReviewBootstrap) {
      return {
        ok: false,
        code: "native_cdp_bootstrap_unavailable",
        message: "Native CDP review transport requested, but WebUiReviewBootstrap is not configured on this server.",
      };
    }
    const preflight = await config.webuiReviewBootstrap.preflight({
      workspaceSessionId: input.workspaceSessionId,
      operatorPrincipalId,
      ownerContextId,
      conversationMode: input.review?.conversationMode,
      provider: input.review?.provider,
      ...(input.review?.pinnedTargetId ? { pinnedTargetId: input.review.pinnedTargetId } : {}),
      allowAutoCreateProject: false,
    });
    if (!preflight.ok) {
      return {
        ok: false,
        code: preflight.code,
        message: `WebUI review preflight failed (${preflight.code}): ${preflight.message}`,
      };
    }
    return {
      ok: true,
      plan: {
        kind: "native_cdp",
        bootstrapPlan: preflight.plan,
        maxRounds,
      },
    };
  }

  if (requestedTransport === "mcp_app") {
    const mode = input.review?.conversationMode ?? "pinned_conversation";
    const reviewerContextId = reviewClaimContextId(config, mode) ?? ownerContextId;
    if (!reviewerContextId || reviewerContextId === "unknown-owner") {
      return {
        ok: false,
        code: "mcp_app_reviewer_context_required",
        message: "MCP App interactive review transport requires an authenticated server-issued reviewer context.",
      };
    }
    return {
      ok: true,
      plan: {
        kind: "mcp_app",
        mode,
        maxRounds,
        ownerPrincipalId: operatorPrincipalId,
        ownerContextId,
        reviewerContextId,
        requireReviewerContext: true,
        pinnedConversationId: input.review?.pinnedTargetId,
      },
    };
  }

  if (requestedTransport === "manual") {
    return {
      ok: true,
      plan: {
        kind: "manual",
        mode: input.review?.conversationMode ?? "isolated_review",
        maxRounds,
        ownerPrincipalId: operatorPrincipalId,
        ownerContextId,
      },
    };
  }

  // Implicit review route resolution (ordinary Kontrol delegation under
  // kontrol_enforced + webui_approval_required): consult the canonical
  // workspace -> WebUI Project resolver first (prefer-existing-binding).
  if (config.db) {
    const resolved = resolveReviewContextForWorkspace({
      database: config.db,
      workspaceSessionId: input.workspaceSessionId,
      requestedProvider: input.review?.provider,
      actingPrincipalId: operatorPrincipalId,
      requireVerifiedIsolation: true,
      requirePrivateSharing: true,
    });
    if (!resolved.ok) {
      if (resolved.code !== "workspace_session_not_found" && resolved.code !== "workspace_project_missing") {
        return {
          ok: false,
          code: resolved.code,
          message: `Canonical WebUI project resolution failed (${resolved.code}): ${resolved.message}`,
        };
      }
    } else if (resolved.context.hasExistingVerifiedBinding && config.webuiReviewBootstrap) {
      const preflight = await config.webuiReviewBootstrap.preflight({
        workspaceSessionId: input.workspaceSessionId,
        operatorPrincipalId,
        ownerContextId,
        conversationMode: input.review?.conversationMode ?? resolved.context.recommendedConversationMode,
        provider: resolved.context.provider,
        ...(input.review?.pinnedTargetId ? { pinnedTargetId: input.review.pinnedTargetId } : {}),
        allowAutoCreateProject: false,
      });
      if (!preflight.ok) {
        return {
          ok: false,
          code: preflight.code,
          message: `Associated WebUI project review preflight failed (${preflight.code}): ${preflight.message}`,
        };
      }
      return {
        ok: true,
        plan: {
          kind: "native_cdp",
          bootstrapPlan: preflight.plan,
          maxRounds,
        },
      };
    }
  }

  // Zero existing verified WebUI project bindings (or no browser bootstrap):
  // attach an explicit interactive mcp_app route bound to this human conversation
  // instead of leaving the review destination undefined or manufacturing a project.
  const mode = input.review?.conversationMode ?? "pinned_conversation";
  const reviewerContextId = reviewClaimContextId(config, mode) ?? ownerContextId;
  return {
    ok: true,
    plan: {
      kind: "mcp_app",
      mode,
      maxRounds,
      ownerPrincipalId: operatorPrincipalId,
      ownerContextId,
      reviewerContextId,
      requireReviewerContext: false,
      pinnedConversationId: input.review?.pinnedTargetId,
    },
  };
}
