/**
 * ReviewRoutePlanner — single authority that plans and pre-validates the
 * durable review route BEFORE creating a work session or dispatching a coding
 * worker.
 *
 * Invariants:
 *  - Re-validates any existing active route via `validateExistingReviewRouteForDispatch`
 *    instead of trusting `status === "active"`.
 *  - Consumes `resolveReviewContextForWorkspace` (`src/webui/review-context-resolver.ts`).
 *  - Enforces a real authenticated server-issued reviewer context for EVERY
 *    `mcp_app` route (including implicit fallback) — never `"unknown-owner"`.
 *  - Uses canonical defaults from `src/review-routing/defaults.ts`.
 */
import type { BridgeConfig } from "../context.js";
import {
  livePrincipalId,
  resolveVerifiedReviewerContext,
  reviewClaimContextId,
  reviewOwnerContextId,
} from "../shared.js";
import type {
  WebUiConversationMode,
  WebUiProjectProvider,
  WebUiReviewBootstrapPlan,
} from "../../webui-projects/types.js";
import { resolveReviewContextForWorkspace } from "../../webui/review-context-resolver.js";
import {
  resolveDefaultConversationMode,
  resolveDefaultMaxRounds,
  type VerifiedReviewerContext,
} from "../../review-routing/defaults.js";
import { validateExistingReviewRouteForDispatch } from "../../review-routing/materializer.js";
import {
  deriveInvocationMode,
  isExternalReviewerTransport,
  type ExternalReviewerTransport,
  type RequiredActivationMode,
  type ReviewerInvocationMode,
} from "../../reviewer-invocation/types.js";
import {
  ExternalReviewerEnrollmentStore,
  enrollmentAllowsWorkspace,
} from "../../reviewer-invocation/enrollment-store.js";

export interface DispatchReviewOptions {
  transport?: "mcp_app" | "native_cdp" | "manual" | ExternalReviewerTransport;
  enrollmentId?: string;
  provider?: WebUiProjectProvider;
  conversationMode?: WebUiConversationMode | "isolated_invocation";
  settlementMode?: "reviewer_only" | "delivery_scoped_client";
  expectedReturnPathPrincipalId?: string;
  expectedConnectorIdentity?: string;
  maxRounds?: number;
  pinnedTargetId?: string;
  /** K-O28-003: Explicit reviewer activation requirement; unattended modes refuse interactive-only mcp_app fallback. */
  requiredActivationMode?: RequiredActivationMode;
}

export type PreparedReviewRoutePlan =
  | {
    kind: "existing";
    routeId: string;
    routeEpoch: number;
    revision: number;
    deliveryTransport: "mcp_app" | "native_cdp" | "manual";
    reviewerTransport?: string;
    enrollmentId?: string;
    threadId?: string;
    browserProfileId?: string;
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
    mode: "pinned_conversation" | "isolated_review";
    maxRounds: number;
    ownerPrincipalId: string;
    ownerContextId: string;
    reviewerContextId: string;
    verifiedReviewerContext: VerifiedReviewerContext;
    pinnedConversationId?: string;
  }
  | {
    kind: "external";
    reviewerTransport: ExternalReviewerTransport;
    invocationMode: ReviewerInvocationMode;
    enrollmentId: string;
    maxRounds: number;
    ownerPrincipalId: string;
    ownerContextId: string;
  }
  | {
    kind: "manual";
    mode: "isolated_review";
    maxRounds: number;
    ownerPrincipalId: string;
    ownerContextId: string;
  };

export type ReviewRoutePlanningDeps = Pick<
  BridgeConfig,
  | "db"
  | "workspaces"
  | "reviewRoutes"
  | "reviewThreads"
  | "webuiProviders"
  | "webuiProjectService"
  | "webuiReviewBootstrap"
  | "principalId"
  | "principalRole"
  | "connectionContext"
  | "connectionConversationId"
  | "connectionMcpSessionId"
  | "serverConfig"
>;

export async function prepareReviewRoute(
  config: ReviewRoutePlanningDeps,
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
  // The dispatch route materializer cannot persist an independent unattended
  // activation requirement across route replacement yet. Reject explicitly
  // rather than silently degrading a requested mode to a different transport.
  const activation = input.review?.requiredActivationMode;
  if (activation && activation !== "interactive" && activation !== "notification_only") {
    return { ok: false, code: "activation_contract_not_supported",
      message: `Explicit "${activation}" activation is not a durable dispatch contract on this tool; use the supported reviewer route configuration workflow instead.` };
  }
  if (activation === "interactive" && input.review?.transport &&
      !["mcp_app", "native_cdp"].includes(input.review.transport)) {
    return { ok: false, code: "transport_activation_mismatch", message: "Interactive activation requires an interactive reviewer transport." };
  }
  const operatorPrincipalId = livePrincipalId(config) ?? config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
  const ownerContextId = reviewOwnerContextId(config);

  const existingRoute = input.existingWorkSessionId
    ? config.reviewRoutes?.getRouteBySession(input.existingWorkSessionId)
    : undefined;
  if (existingRoute && !input.review) {
    if (existingRoute.status === "active" && config.reviewRoutes) {
      const checked = validateExistingReviewRouteForDispatch({
        database: config.db,
        reviewRoutes: config.reviewRoutes,
        reviewThreads: config.reviewThreads,
        providers: config.webuiProviders,
        route: existingRoute,
        actingPrincipalId: livePrincipalId(config) ?? config.principalId,
        expectedReviewerContextId: reviewClaimContextId(config, existingRoute.mode) ?? ownerContextId,
      });
      if (!checked.ok) {
        return {
          ok: false,
          code: checked.code,
          message: `Existing review route validation failed (${checked.code}): ${checked.message}`,
        };
      }
      return {
        ok: true,
        plan: {
          kind: "existing",
          routeId: existingRoute.id,
          routeEpoch: existingRoute.routeEpoch,
          revision: existingRoute.revision,
          deliveryTransport: existingRoute.deliveryTransport,
          threadId: checked.thread?.id,
          browserProfileId: existingRoute.browserProfileId,
          webuiProvider: existingRoute.webuiProvider,
          webuiProjectBindingId: existingRoute.webuiProjectBindingId,
          webuiProjectBindingRevision: existingRoute.webuiProjectBindingRevision,
        },
      };
    }
    if (input.reviewRouteRequired && existingRoute.status !== "active") {
      return {
        ok: false,
        code: "review_route_not_active",
        message: `Existing review route ${existingRoute.id} has status "${existingRoute.status}"; resume or reconfigure it before dispatching another reviewed worker.`,
      };
    }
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

  const requestedTransport = input.review?.transport;
  if (input.review?.enrollmentId && !isExternalReviewerTransport(requestedTransport)) {
    return { ok: false, code: "external_transport_required", message: "enrollmentId requires an explicit compatible external reviewer transport." };
  }
  const maxRounds = input.review?.maxRounds ?? resolveDefaultMaxRounds("review_loop");

  if (isExternalReviewerTransport(requestedTransport)) {
    const enrollmentId = input.review?.enrollmentId?.trim() ?? "";
    if (!enrollmentId) {
      return {
        ok: false,
        code: "external_enrollment_required",
        message: `External reviewer transport "${requestedTransport}" requires an explicit enrollmentId.`,
      };
    }
    if (config.db) {
      const enrollment = new ExternalReviewerEnrollmentStore(config.db).get(enrollmentId);
      if (!enrollment) {
        return { ok: false, code: "external_enrollment_not_found", message: `Unknown external reviewer enrollment "${enrollmentId}".` };
      }
      if (enrollment.status !== "active") {
        return { ok: false, code: "external_enrollment_inactive", message: `External reviewer enrollment "${enrollmentId}" is ${enrollment.status}.` };
      }
      if (enrollment.expiresAt && Date.now() >= Date.parse(enrollment.expiresAt)) {
        return { ok: false, code: "external_enrollment_expired", message: `External reviewer enrollment "${enrollmentId}" expired at ${enrollment.expiresAt}.` };
      }
      if (enrollment.transport !== requestedTransport) {
        return {
          ok: false,
          code: "external_transport_mismatch",
          message: `Enrollment "${enrollmentId}" is bound to transport "${enrollment.transport}", not "${requestedTransport}".`,
        };
      }
      if (!enrollmentAllowsWorkspace(enrollment, input.workspaceSessionId)) {
        return {
          ok: false,
          code: "external_enrollment_workspace_forbidden",
          message: `Enrollment "${enrollmentId}" is not authorized for workspace "${input.workspaceSessionId}".`,
        };
      }
    }
    return {
      ok: true,
      plan: {
        kind: "external",
        reviewerTransport: requestedTransport,
        invocationMode: deriveInvocationMode(requestedTransport),
        enrollmentId,
        maxRounds,
        ownerPrincipalId: operatorPrincipalId,
        ownerContextId,
      },
    };
  }

  const webuiConversationMode: WebUiConversationMode | undefined =
    input.review?.conversationMode === "isolated_invocation" ? undefined : input.review?.conversationMode;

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
      conversationMode: webuiConversationMode,
      purpose: "review_loop",
      ...(input.review?.settlementMode ? { settlementMode: input.review.settlementMode } : {}),
      ...(input.review?.expectedReturnPathPrincipalId ? { expectedReturnPathPrincipalId: input.review.expectedReturnPathPrincipalId } : {}),
      ...(input.review?.expectedConnectorIdentity ? { expectedConnectorIdentity: input.review.expectedConnectorIdentity } : {}),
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
    if (
      input.review?.requiredActivationMode
      && input.review.requiredActivationMode !== "interactive"
      && input.review.requiredActivationMode !== "notification_only"
    ) {
      return {
        ok: false,
        code: "unattended_reviewer_activation_unavailable",
        message: `Workflow requires "${input.review.requiredActivationMode}" reviewer activation, which interactive-only mcp_app transport cannot guarantee.`,
      };
    }
    if (input.review?.settlementMode && input.review.settlementMode !== "reviewer_only") {
      return {
        ok: false,
        code: "incompatible_settlement_mode",
        message: `mcp_app transport requires settlementMode='reviewer_only'; explicit settlementMode='${input.review.settlementMode}' is not supported.`,
      };
    }
    const rawMode = webuiConversationMode ?? resolveDefaultConversationMode({ transport: "mcp_app", hasProjectBinding: false });
    if (rawMode === "persistent_project_thread" || rawMode === "persistent_session_thread") {
      return {
        ok: false,
        code: "mcp_app_mode_unsupported",
        message: `mcp_app review transport does not support ${rawMode}; use pinned_conversation or isolated_review.`,
      };
    }
    const verifiedCtx = resolveVerifiedReviewerContext(config, rawMode);
    if (!verifiedCtx) {
      return {
        ok: false,
        code: "mcp_app_reviewer_context_required",
        message: "mcp_app_reviewer_context_required: MCP App interactive review transport requires an authenticated server-issued reviewer context.",
      };
    }
    return {
      ok: true,
      plan: {
        kind: "mcp_app",
        mode: rawMode,
        maxRounds,
        ownerPrincipalId: verifiedCtx.principalId,
        ownerContextId: verifiedCtx.contextId,
        reviewerContextId: verifiedCtx.contextId,
        verifiedReviewerContext: verifiedCtx,
        pinnedConversationId: input.review?.pinnedTargetId,
      },
    };
  }

  if (requestedTransport === "manual") {
    const rawMode = input.review?.conversationMode ?? resolveDefaultConversationMode({ transport: "manual", hasProjectBinding: false });
    if (rawMode !== "isolated_review") {
      return {
        ok: false,
        code: "manual_mode_unsupported",
        message: `manual review transport only supports isolated_review (got "${rawMode}").`,
      };
    }
    return {
      ok: true,
      plan: {
        kind: "manual",
        mode: "isolated_review",
        maxRounds,
        ownerPrincipalId: operatorPrincipalId,
        ownerContextId,
      },
    };
  }

  // Implicit review route resolution:
  // Only consult legacy browser-backed WebUI Project bindings when explicitly
  // operating under the legacy `webui_supervised` profile or when the caller
  // explicitly requested a WebUI provider / browser conversation mode.
  // Under native MCP/ACP profiles (`native_orchestration`, `workspace_only`,
  // `acp_enabled`), native authenticated reviewer routing is first-class and
  // NEVER attempts browser provisioning.
  const allowImplicitLegacyWebUiRoute =
    config.serverConfig?.deploymentProfile === "webui_supervised"
    || Boolean(input.review?.provider)
    || webuiConversationMode === "persistent_project_thread"
    || webuiConversationMode === "persistent_session_thread";
  if (config.db && allowImplicitLegacyWebUiRoute) {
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
        conversationMode: webuiConversationMode ?? resolved.context.recommendedConversationMode,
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
  // attach an explicit interactive mcp_app route bound to this authenticated
  // host conversation. Refuse silent degradation to interactive mcp_app when
  // the workflow explicitly requires an unattended activation mode.
  if (
    input.review?.requiredActivationMode
    && input.review.requiredActivationMode !== "interactive"
    && input.review.requiredActivationMode !== "notification_only"
  ) {
    return {
      ok: false,
      code: "unattended_reviewer_activation_unavailable",
      message: `Workflow requires "${input.review.requiredActivationMode}" reviewer activation, but only interactive mcp_app fallback is available (no qualified unattended reviewer route).`,
    };
  }
  if (input.review?.settlementMode && input.review.settlementMode !== "reviewer_only") {
    return {
      ok: false,
      code: "incompatible_settlement_mode",
      message: `mcp_app fallback transport requires settlementMode='reviewer_only'; explicit settlementMode='${input.review.settlementMode}' is not supported.`,
    };
  }
  const rawMode = webuiConversationMode ?? resolveDefaultConversationMode({ transport: "mcp_app", hasProjectBinding: false });
  if (rawMode === "persistent_project_thread") {
    return {
      ok: false,
      code: "webui_project_unbound",
      message: "persistent_project_thread requires an existing verified WebUI Project binding.",
    };
  }
  if (rawMode === "persistent_session_thread") {
    return {
      ok: false,
      code: "mcp_app_mode_unsupported",
      message: "persistent_session_thread requires native_cdp review transport.",
    };
  }
  const verifiedCtx = resolveVerifiedReviewerContext(config, rawMode);
  if (!verifiedCtx) {
    return {
      ok: false,
      code: "mcp_app_reviewer_context_required",
      message: "mcp_app_reviewer_context_required: Reviewed dispatch on an unbound workspace requires an authenticated server-issued reviewer context for interactive mcp_app review (or explicit native_cdp/manual transport).",
    };
  }
  return {
    ok: true,
    plan: {
      kind: "mcp_app",
      mode: rawMode,
      maxRounds,
      ownerPrincipalId: verifiedCtx.principalId,
      ownerContextId: verifiedCtx.contextId,
      reviewerContextId: verifiedCtx.contextId,
      verifiedReviewerContext: verifiedCtx,
      pinnedConversationId: input.review?.pinnedTargetId,
    },
  };
}
