/**
 * ReviewRouteActivator — single reusable route configuration & thread-attachment
 * authority shared across:
 *   - `dispatchToRegisteredAgent` (`src/bridge/dispatch/review-route-attacher.ts`)
 *   - `configure_review_loop` MCP tool (`src/bridge/handoff-tools/route-tools.ts`)
 *   - `kontrol review-loop on` CLI (`src/cli.ts`)
 *
 * Guarantees that all three entry points honor the exact same canonical
 * workspace -> WebUI Project resolution (`resolveReviewContextForWorkspace`),
 * fail closed on ambiguity / constraint mismatch / profile ownership mismatch,
 * default bound projects to `persistent_project_thread`, and attach an active
 * interactive or automated review thread immediately on enablement.
 */
import type { DatabaseHandle } from "../../db/client.js";
import type { EventStore } from "../../event-log.js";
import type { ReviewRoute, ReviewRouteStore } from "../../review-handoff/route-store.js";
import type { ReviewThread, ReviewThreadStore } from "../../review-thread/thread-store.js";
import type {
  WebUiConversationMode,
  WebUiProjectProvider,
} from "../../webui-projects/types.js";
import { resolveReviewContextForWorkspace } from "../../webui/review-context-resolver.js";

export interface ConfigureAndAttachReviewRouteDeps {
  database?: DatabaseHandle;
  reviewRoutes: ReviewRouteStore;
  reviewThreads?: ReviewThreadStore;
  reviewBrowserProfiles?: {
    get(profileId: string): { ownerPrincipalId: string } | undefined;
  };
  eventStore?: Pick<EventStore, "appendEvent">;
}

export interface ConfigureAndAttachReviewRouteInput {
  workSessionId: string;
  workspaceSessionId?: string;
  enabled: boolean;
  ownerPrincipalId: string;
  ownerContextId: string;
  reviewerPrincipalId?: string;
  /** Explicit interactive reviewer context ID or mode-aware resolver for mcp_app. */
  reviewerContextId?: string;
  resolveReviewerContextId?: (mode: WebUiConversationMode) => string | undefined;
  mode?: WebUiConversationMode;
  purpose?: "review_loop" | "supervisor_transport";
  deliveryTransport?: "mcp_app" | "native_cdp" | "manual";
  settlementMode?: "reviewer_only" | "delivery_scoped_client";
  browserProfileId?: string;
  webuiProvider?: WebUiProjectProvider;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
  maxReviewRounds?: number;
  pinnedConversationId?: string;
  skillId?: string;
  skillVersion?: string;
  skillConfigSha256?: string;
  expectedRevision?: number;
  /** Enforce that the selected native_cdp browser profile is owned by ownerPrincipalId. */
  requireProfileOwnership?: boolean;
  /** Require an authenticated reviewer context when activating an explicit mcp_app route. */
  requireInteractiveReviewerContext?: boolean;
  /** When true and deliveryTransport is omitted, promote bound workspaces to native_cdp. */
  allowAutoSelectTransport?: boolean;
  /** Attach an active interactive/automated review thread immediately when enabled (default true). */
  attachThread?: boolean;
}

export interface ConfigureAndAttachReviewRouteResult {
  route: ReviewRoute;
  thread?: ReviewThread;
}

export function configureAndAttachReviewRoute(
  deps: ConfigureAndAttachReviewRouteDeps,
  input: ConfigureAndAttachReviewRouteInput,
): ConfigureAndAttachReviewRouteResult {
  const existingRoute = deps.reviewRoutes.getRouteBySession(input.workSessionId);
  let effectiveTransport = input.deliveryTransport;
  let effectiveBrowserProfileId = input.browserProfileId;
  let effectiveProvider = input.webuiProvider?.trim() ? input.webuiProvider.trim().toLowerCase() as WebUiProjectProvider : undefined;
  let effectiveProjectBindingId = input.webuiProjectBindingId;
  let effectiveProjectBindingRevision = input.webuiProjectBindingRevision;
  let effectiveMode = input.mode;
  let effectiveSettlementMode = input.settlementMode;

  const shouldResolveWorkspaceProject =
    input.enabled
    && Boolean(deps.database && input.workspaceSessionId)
    && (
      effectiveTransport === "native_cdp"
      || (effectiveTransport === undefined && input.allowAutoSelectTransport === true)
    );

  if (shouldResolveWorkspaceProject && deps.database && input.workspaceSessionId) {
    const resolved = resolveReviewContextForWorkspace({
      database: deps.database,
      workspaceSessionId: input.workspaceSessionId,
      requestedProvider: effectiveProvider,
      requestedTransport: effectiveTransport ?? "native_cdp",
      actingPrincipalId: input.requireProfileOwnership ? input.ownerPrincipalId : undefined,
      requireVerifiedIsolation: true,
      requirePrivateSharing: true,
    });
    if (!resolved.ok) {
      if (resolved.code !== "workspace_session_not_found" && resolved.code !== "workspace_project_missing") {
        throw new Error(`${resolved.code}: ${resolved.message}`);
      }
    } else if (resolved.context.hasExistingVerifiedBinding) {
      // Treat any caller-supplied binding/profile/provider arguments as explicit
      // constraints verified against the resolved authority rather than a reason
      // to bypass canonical resolution.
      if (effectiveProjectBindingId && effectiveProjectBindingId !== resolved.context.webuiProjectBindingId) {
        throw new Error(
          `webui_project_binding_mismatch: requested webuiProjectBindingId "${effectiveProjectBindingId}" does not match canonical workspace binding "${resolved.context.webuiProjectBindingId}".`,
        );
      }
      if (
        effectiveProjectBindingRevision !== undefined
        && resolved.context.webuiProjectBindingRevision !== undefined
        && effectiveProjectBindingRevision !== resolved.context.webuiProjectBindingRevision
      ) {
        throw new Error(
          `webui_project_binding_revision_mismatch: requested webuiProjectBindingRevision ${effectiveProjectBindingRevision} does not match canonical workspace binding revision ${resolved.context.webuiProjectBindingRevision}.`,
        );
      }
      if (effectiveBrowserProfileId && resolved.context.browserProfileId && effectiveBrowserProfileId !== resolved.context.browserProfileId) {
        throw new Error(
          `webui_profile_mismatch: requested browserProfileId "${effectiveBrowserProfileId}" does not match canonical workspace binding profile "${resolved.context.browserProfileId}".`,
        );
      }
      if (effectiveProvider && resolved.context.provider && effectiveProvider !== resolved.context.provider.toLowerCase()) {
        throw new Error(
          `webui_provider_mismatch: requested webuiProvider "${effectiveProvider}" does not match canonical workspace binding provider "${resolved.context.provider}".`,
        );
      }
      effectiveTransport = effectiveTransport ?? "native_cdp";
      effectiveProjectBindingId = resolved.context.webuiProjectBindingId;
      effectiveProjectBindingRevision = resolved.context.webuiProjectBindingRevision;
      effectiveBrowserProfileId = resolved.context.browserProfileId;
      effectiveProvider = resolved.context.provider;
      effectiveMode = effectiveMode ?? resolved.context.recommendedConversationMode;
    }
  }

  if (input.enabled && effectiveTransport === "native_cdp") {
    const selectedProfileId = effectiveBrowserProfileId ?? existingRoute?.browserProfileId;
    if (input.requireProfileOwnership) {
      const profile = selectedProfileId ? deps.reviewBrowserProfiles?.get(selectedProfileId) : undefined;
      if (!input.ownerPrincipalId || !profile || profile.ownerPrincipalId !== input.ownerPrincipalId) {
        throw new Error("Native CDP review delivery requires a browser profile owned by the authenticated reviewer.");
      }
    }
    effectiveBrowserProfileId = selectedProfileId;
  }

  const resolvedMode: WebUiConversationMode =
    effectiveMode
    ?? (effectiveTransport === "mcp_app"
      ? "pinned_conversation"
      : existingRoute?.mode ?? "isolated_review");

  const shouldAttachInteractiveThread =
    input.enabled
    && input.attachThread !== false
    && input.deliveryTransport === "mcp_app"
    && Boolean(deps.reviewThreads);

  let interactiveReviewerContextId: string | undefined;
  if (shouldAttachInteractiveThread) {
    interactiveReviewerContextId =
      input.resolveReviewerContextId?.(resolvedMode)
      ?? input.reviewerContextId;
    if (
      input.requireInteractiveReviewerContext !== false
      && (!interactiveReviewerContextId || interactiveReviewerContextId === "unknown-owner")
    ) {
      throw new Error("MCP App interactive review transport requires an authenticated server-issued reviewer context.");
    }
  }

  const route = deps.reviewRoutes.configure({
    workSessionId: input.workSessionId,
    ownerPrincipalId: input.ownerPrincipalId,
    ownerContextId: input.ownerContextId,
    enabled: input.enabled,
    mode: resolvedMode,
    purpose: input.purpose,
    maxReviewRounds: input.maxReviewRounds ?? existingRoute?.maxReviewRounds ?? 3,
    pinnedConversationId: input.pinnedConversationId,
    deliveryTransport: effectiveTransport,
    settlementMode: effectiveSettlementMode,
    browserProfileId: effectiveBrowserProfileId,
    webuiProvider: effectiveProvider,
    webuiProjectBindingId: effectiveProjectBindingId,
    webuiProjectBindingRevision: effectiveProjectBindingRevision,
    skillId: input.skillId,
    skillVersion: input.skillVersion,
    skillConfigSha256: input.skillConfigSha256,
    expectedRevision: input.expectedRevision,
  });

  let thread: ReviewThread | undefined;
  if (input.enabled && input.attachThread !== false && deps.reviewThreads && route.status === "active") {
    if (shouldAttachInteractiveThread && interactiveReviewerContextId && interactiveReviewerContextId !== "unknown-owner") {
      thread = deps.reviewThreads.ensureInteractiveReviewThread({
        routeId: route.id,
        routeEpoch: route.routeEpoch,
        reviewerPrincipalId: input.reviewerPrincipalId ?? input.ownerPrincipalId,
        reviewerContextId: interactiveReviewerContextId,
        hostKind: "mcp_app",
      });
    } else if (route.deliveryTransport === "native_cdp" && route.browserProfileId) {
      thread = deps.reviewThreads.ensureAutomatedTransportBinding({
        routeId: route.id,
        routeEpoch: route.routeEpoch,
        reviewerPrincipalId: "webui-reviewer",
        browserProfileId: route.browserProfileId,
      });
    }
  }

  deps.eventStore?.appendEvent({
    type: "review.route.configured",
    sessionId: input.workSessionId,
    payload: {
      routeId: route.id,
      status: route.status,
      mode: route.mode,
      deliveryTransport: route.deliveryTransport,
      settlementMode: route.settlementMode,
      maxReviewRounds: route.maxReviewRounds,
      skillId: route.skillId,
      skillVersion: route.skillVersion,
      skillConfigSha256: route.skillConfigSha256,
      revision: route.revision,
      routeEpoch: route.routeEpoch,
      ...(route.webuiProvider ? { webuiProvider: route.webuiProvider } : {}),
      ...(route.webuiProjectBindingId ? { webuiProjectBindingId: route.webuiProjectBindingId } : {}),
      ...(route.webuiProjectBindingRevision !== undefined ? { webuiProjectBindingRevision: route.webuiProjectBindingRevision } : {}),
      ...(thread ? { reviewThreadId: thread.id } : {}),
    },
  });

  return { route, thread };
}
