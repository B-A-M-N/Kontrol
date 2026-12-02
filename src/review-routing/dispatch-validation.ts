/**
 * DispatchValidation — canonical pre-dispatch validator for existing active
 * review routes. Verifies exact current route, thread, provider, profile,
 * authentication, and Project binding authority before worker dispatch.
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewBrowserProfiles, reviewBrowserProviderAuth } from "../db/schema.js";
import type { ReviewRoute, ReviewRouteStore } from "../review-handoff/route-store.js";
import type { ReviewThread, ReviewThreadStore } from "../review-thread/thread-store.js";
import type { WebUiProjectProvider } from "../webui-projects/types.js";
import { validateRouteProjectBinding } from "../webui-projects/validation.js";
import { createDefaultWebUiProviderRegistry } from "../review-browser/provider-registry.js";
import type { WebUiProviderRegistry } from "../review-browser/provider-driver.js";
import { classifyRouteReturnPathState } from "../webui/return-path-identity.js";
import { validateExistingExternalRouteForDispatch } from "./external-route-resolver.js";
import { isActionableReviewerContext } from "./defaults.js";
import type { RequiredActivationMode } from "../reviewer-invocation/types.js";

export interface ValidateExistingRouteInput {
  database?: DatabaseHandle;
  reviewRoutes: ReviewRouteStore;
  reviewThreads?: ReviewThreadStore;
  providers?: Pick<WebUiProviderRegistry, "getCapabilities">;
  route: ReviewRoute;
  expectedInstallationId?: string;
  actingPrincipalId?: string;
  expectedReviewerContextId?: string;
  configuredReturnPath?: { authenticatedPrincipalId?: string; connectorIdentity?: string };
  requiredActivationMode?: RequiredActivationMode;
}

export type ValidateExistingRouteResult =
  | { ok: true; route: ReviewRoute; thread?: ReviewThread }
  | { ok: false; code: string; message: string };

export function validateExistingReviewRouteForDispatch(
  input: ValidateExistingRouteInput,
): ValidateExistingRouteResult {
  const { route } = input;
  const providers = input.providers ?? createDefaultWebUiProviderRegistry();

  if (route.status !== "active") {
    return {
      ok: false,
      code: "review_route_not_active",
      message: `Existing review route ${route.id} has status "${route.status}" and cannot accept a new dispatch.`,
    };
  }
  if (input.expectedInstallationId && route.installationId && route.installationId !== input.expectedInstallationId) {
    return {
      ok: false,
      code: "review_route_installation_mismatch",
      message: `Existing review route ${route.id} belongs to installation ${route.installationId}, not ${input.expectedInstallationId}.`,
    };
  }

  if (route.deliveryTransport === "manual") {
    if (route.settlementMode !== "reviewer_only") {
      return {
        ok: false,
        code: "manual_route_invalid_settlement",
        message: `Manual review route ${route.id} has unsupported settlementMode "${route.settlementMode}".`,
      };
    }
    // K-WAKE-R2-001: Validate external reviewer enrollment & transport before worker dispatch.
    const extCheck = validateExistingExternalRouteForDispatch(route, input.database);
    if (!extCheck.ok) return extCheck;
    return { ok: true, route };
  }

  const thread = input.reviewThreads?.getForRoute(route.id, route.routeEpoch);
  if (
    !thread
    || thread.status !== "active"
    || thread.routeId !== route.id
    || thread.routeEpoch !== route.routeEpoch
    || thread.workSessionId !== route.workSessionId
  ) {
    return {
      ok: false,
      code: "review_thread_missing_or_inactive",
      message: `Existing active ${route.deliveryTransport} review route ${route.id} (epoch ${route.routeEpoch}) has no active current-epoch reviewer thread.`,
    };
  }

  if (route.deliveryTransport === "mcp_app") {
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

  const provider = (route.webuiProvider?.trim().toLowerCase() || "chatgpt") as WebUiProjectProvider;
  const capabilities = providers.getCapabilities(provider);
  if (!capabilities?.supportsNativeReviewDelivery) {
    return {
      ok: false,
      code: "provider_native_review_unsupported",
      message: `Existing native_cdp route ${route.id} references provider "${provider}" which does not support native review delivery.`,
    };
  }
  if (route.mode === "pinned_conversation" && !capabilities.supportsPinnedConversationBinding) {
    return {
      ok: false,
      code: "provider_pinned_binding_unsupported",
      message: `Existing native_cdp route ${route.id} requests pinned_conversation, which provider "${provider}" does not support.`,
    };
  }
  if (route.mode === "persistent_session_thread" && !capabilities.supportsPersistentSessionThread) {
    return {
      ok: false,
      code: "provider_persistent_session_unsupported",
      message: `Existing native_cdp route ${route.id} requests persistent_session_thread, which provider "${provider}" does not support.`,
    };
  }
  if (route.settlementMode === "delivery_scoped_client" && !capabilities.supportsDeliveryScopedClientSettlement) {
    return {
      ok: false,
      code: "provider_delivery_settlement_unsupported",
      message: `Existing native_cdp route ${route.id} uses delivery_scoped_client, which provider "${provider}" does not support.`,
    };
  }
  const returnPathState = classifyRouteReturnPathState({
    settlementMode: route.settlementMode,
    expectedReturnPathPrincipalId: route.expectedReturnPathPrincipalId,
    expectedConnectorIdentity: route.expectedConnectorIdentity,
    configuredReturnPath: input.configuredReturnPath,
  });
  if (returnPathState === "legacy_requires_rebinding") {
    return {
      ok: false,
      code: "return_path_rebinding_required",
      message: `Existing delivery_scoped_client route ${route.id} has no persisted return-path identity while server configuration pins one; rebind the route via configure_review_loop before dispatch.`,
    };
  }
  if (!route.browserProfileId) {
    return {
      ok: false,
      code: "native_cdp_profile_missing",
      message: `Existing native_cdp route ${route.id} has no browserProfileId.`,
    };
  }
  if (thread.reviewerPrincipalId !== "webui-reviewer" || thread.browserProfileId !== route.browserProfileId) {
    return {
      ok: false,
      code: "review_thread_transport_mismatch",
      message: `Existing native_cdp review thread ${thread.id} does not match route browserProfileId "${route.browserProfileId}" or automated reviewer identity.`,
    };
  }

  if (input.database) {
    const profile = input.database.db.select().from(reviewBrowserProfiles)
      .where(eq(reviewBrowserProfiles.id, route.browserProfileId))
      .get();
    if (!profile) {
      return {
        ok: false,
        code: "webui_profile_missing",
        message: `Existing native_cdp route ${route.id} references missing browser profile "${route.browserProfileId}".`,
      };
    }
    if (input.actingPrincipalId?.trim() && profile.ownerPrincipalId !== input.actingPrincipalId.trim()) {
      return {
        ok: false,
        code: "webui_profile_forbidden",
        message: `Browser profile "${route.browserProfileId}" is not owned by principal "${input.actingPrincipalId}".`,
      };
    }
    const providerAuth = input.database.db.select().from(reviewBrowserProviderAuth)
      .where(and(
        eq(reviewBrowserProviderAuth.profileId, route.browserProfileId),
        eq(reviewBrowserProviderAuth.provider, provider),
      ))
      .get();
    const effectiveAuthState = providerAuth?.authState ?? (provider === "chatgpt" ? profile.authState : "unknown");
    if (effectiveAuthState !== "authenticated") {
      return {
        ok: false,
        code: "webui_auth_required",
        message: `Browser profile "${route.browserProfileId}" is not authenticated for provider "${provider}" (state=${effectiveAuthState}).`,
      };
    }
  }

  if (route.mode === "persistent_project_thread" && !route.webuiProjectBindingId) {
    return {
      ok: false,
      code: "webui_project_unbound",
      message: `Existing persistent_project_thread route ${route.id} has no verified WebUI Project binding.`,
    };
  }

  if (route.webuiProjectBindingId) {
    if (!capabilities.supportsProjectPolicy) {
      return {
        ok: false,
        code: "provider_project_policy_unsupported",
        message: `Existing route ${route.id} has a Project binding for provider "${provider}" which does not support Project policy.`,
      };
    }
    if (route.webuiProjectBindingRevision === undefined) {
      return {
        ok: false,
        code: "webui_project_binding_revision_missing",
        message: `Existing project-bound route ${route.id} is missing webuiProjectBindingRevision.`,
      };
    }
    if (input.database) {
      const checked = validateRouteProjectBinding({
        database: input.database,
        bindingId: route.webuiProjectBindingId,
        expectedBindingRevision: route.webuiProjectBindingRevision,
        expectedBrowserProfileId: route.browserProfileId,
        workSessionId: route.workSessionId,
        requireVerifiedIsolation: true,
        requirePrivateSharing: true,
      });
      if (!checked.ok) {
        return {
          ok: false,
          code: checked.code,
          message: `Existing route ${route.id} failed Project binding revalidation (${checked.code}): ${checked.message}`,
        };
      }
      if (checked.binding.provider.toLowerCase() !== provider) {
        return {
          ok: false,
          code: "webui_provider_mismatch",
          message: `Existing route ${route.id} provider "${provider}" does not match binding provider "${checked.binding.provider}".`,
        };
      }
    }
  }

  return { ok: true, route, thread };
}
