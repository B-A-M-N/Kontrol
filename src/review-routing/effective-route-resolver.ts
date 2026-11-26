/**
 * EffectiveReviewRouteResolver — resolves workspace/Project binding inheritance,
 * rejects explicit caller-requested illegal combinations before applying defaults,
 * enforces server-issued `VerifiedReviewerContext` for active interactive routes,
 * and produces a validated discriminated `ReviewRouteSpec` before any durable write.
 */
import type { DatabaseHandle } from "../db/client.js";
import type { ReviewDeliveryTransport, ReviewRoute, ReviewRoutePurpose, ReviewSettlementMode } from "../review-handoff/route-store.js";
import type { WebUiConversationMode, WebUiProjectProvider } from "../webui-projects/types.js";
import { resolveReviewContextForWorkspace } from "../webui/review-context-resolver.js";
import type { WebUiProviderRegistry } from "../review-browser/provider-driver.js";
import { isActionableReviewerContext, resolveDefaultConversationMode, resolveDefaultMaxRounds, type VerifiedReviewerContext } from "./defaults.js";
import type { ReviewerContextPolicy, ReviewerInvocationMode, ReviewerTransport } from "../reviewer-invocation/types.js";
import { tryResolveExternalReviewRouteSpec } from "./external-route-resolver.js";
import { normalizeAndValidateReviewRouteSpec, type ReviewRouteSpec, type VerifiedProjectBindingRef } from "./spec.js";

const VALID_VERIFIED_SOURCES = new Set<VerifiedReviewerContext["source"]>([
  "trusted_owner",
  "transport_session",
  "authenticated_principal",
]);

export function isVerifiedReviewerContext(value: unknown): value is VerifiedReviewerContext {
  if (!value || typeof value !== "object") return false;
  const ctx = value as Partial<VerifiedReviewerContext>;
  return (
    ctx.authenticated === true
    && typeof ctx.principalId === "string"
    && ctx.principalId.trim().length > 0
    && typeof ctx.contextId === "string"
    && isActionableReviewerContext(ctx.contextId)
    && typeof ctx.source === "string"
    && VALID_VERIFIED_SOURCES.has(ctx.source as VerifiedReviewerContext["source"])
  );
}

export interface ResolveEffectiveRouteInput {
  database?: DatabaseHandle;
  reviewBrowserProfiles?: {
    get(profileId: string): { ownerPrincipalId: string } | undefined;
  };
  providers: Pick<WebUiProviderRegistry, "getCapabilities">;
  existingRoute?: ReviewRoute;
  workspaceSessionId?: string;
  ownerPrincipalId: string;
  ownerContextId: string;
  reviewerPrincipalId?: string;
  verifiedReviewerContext?: VerifiedReviewerContext;
  resolveVerifiedReviewerContext?: (mode: WebUiConversationMode) => VerifiedReviewerContext | undefined;
  /** Raw diagnostic/persisted reference only; NEVER sufficient to activate an interactive mcp_app route. */
  reviewerContextId?: string;
  mode?: WebUiConversationMode;
  purpose: ReviewRoutePurpose;
  deliveryTransport?: ReviewDeliveryTransport;
  reviewerTransport?: ReviewerTransport;
  invocationMode?: ReviewerInvocationMode;
  contextPolicy?: ReviewerContextPolicy;
  enrollmentId?: string;
  settlementMode?: ReviewSettlementMode;
  browserProfileId?: string;
  webuiProvider?: WebUiProjectProvider;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
  maxReviewRounds?: number;
  pinnedConversationId?: string;
  pinnedTargetId?: string;
  requireProfileOwnership?: boolean;
  requireInteractiveReviewerContext?: boolean;
  allowAutoSelectTransport?: boolean;
}

export interface ResolvedEffectiveRoute {
  spec: ReviewRouteSpec;
  /**
   * True when an interactive `mcp_app` route was explicitly requested with
   * `requireInteractiveReviewerContext: false` without a verified interactive
   * reviewer context. Such routes MUST remain `paused` (non-dispatchable)
   * until authorized activation and must never become active.
   */
  materializePausedPendingActivation: boolean;
}

export function resolveEffectiveReviewRouteSpec(
  input: ResolveEffectiveRouteInput,
): ResolvedEffectiveRoute {
  const { existingRoute, purpose, providers } = input;

  // K-WAKE-R2-001: Discriminated external reviewer route resolution
  const externalResolved = tryResolveExternalReviewRouteSpec(input);
  if (externalResolved) return externalResolved;

  let effectiveTransport: ReviewDeliveryTransport | undefined = input.deliveryTransport;
  let effectiveBrowserProfileId = input.browserProfileId;
  let effectiveProvider = input.webuiProvider?.trim()
    ? input.webuiProvider.trim().toLowerCase() as WebUiProjectProvider
    : undefined;
  let effectiveProjectBindingId = input.webuiProjectBindingId;
  let effectiveProjectBindingRevision = input.webuiProjectBindingRevision;
  let effectiveMode = input.mode;
  const effectiveSettlementMode = input.settlementMode;

  const candidateTransport: ReviewDeliveryTransport =
    effectiveTransport ?? existingRoute?.deliveryTransport ?? "mcp_app";

  const shouldResolveWorkspaceProject =
    Boolean(input.database && input.workspaceSessionId)
    && (
      candidateTransport === "native_cdp"
      || (effectiveTransport === undefined && input.allowAutoSelectTransport === true)
    );

  if (shouldResolveWorkspaceProject && input.database && input.workspaceSessionId) {
    const resolved = resolveReviewContextForWorkspace({
      database: input.database,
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

  const normalizedTransport: ReviewDeliveryTransport =
    effectiveTransport ?? existingRoute?.deliveryTransport ?? "mcp_app";

  if (normalizedTransport === "native_cdp") {
    const selectedProfileId = effectiveBrowserProfileId ?? existingRoute?.browserProfileId;
    if (input.requireProfileOwnership) {
      const profile = selectedProfileId ? input.reviewBrowserProfiles?.get(selectedProfileId) : undefined;
      if (!input.ownerPrincipalId || !profile || profile.ownerPrincipalId !== input.ownerPrincipalId) {
        throw new Error("Native CDP review delivery requires a browser profile owned by the authenticated reviewer.");
      }
    }
    effectiveBrowserProfileId = selectedProfileId;
    effectiveProvider = effectiveProvider ?? existingRoute?.webuiProvider ?? "chatgpt";
    if (!effectiveProjectBindingId && existingRoute?.webuiProjectBindingId && existingRoute.deliveryTransport === "native_cdp") {
      if (
        existingRoute.webuiProvider === effectiveProvider
        && existingRoute.browserProfileId === effectiveBrowserProfileId
      ) {
        effectiveProjectBindingId = existingRoute.webuiProjectBindingId;
        effectiveProjectBindingRevision = effectiveProjectBindingRevision ?? existingRoute.webuiProjectBindingRevision;
      }
    }
  }

  // Reject explicit caller-requested illegal combinations BEFORE applying defaults
  // or inheriting fields so incompatible requests are NEVER silently normalized away.
  if (normalizedTransport === "mcp_app") {
    if (input.purpose !== undefined && input.purpose !== "review_loop") {
      throw new Error(`mcp_app_purpose_unsupported: mcp_app transport only supports purpose="review_loop" (got "${input.purpose}").`);
    }
    if (input.settlementMode !== undefined && input.settlementMode !== "reviewer_only") {
      throw new Error(`mcp_app_settlement_mode_unsupported: mcp_app transport only supports settlementMode="reviewer_only" (got "${input.settlementMode}").`);
    }
    if (input.mode === "persistent_project_thread" || input.mode === "persistent_session_thread") {
      throw new Error(`mcp_app_mode_unsupported: mcp_app transport does not support mode="${input.mode}"; use pinned_conversation or isolated_review.`);
    }
    if (input.webuiProvider !== undefined) {
      throw new Error(`mcp_app_provider_unsupported: mcp_app transport cannot specify webuiProvider="${input.webuiProvider}".`);
    }
    if (input.webuiProjectBindingId !== undefined) {
      throw new Error("mcp_app_project_binding_unsupported: mcp_app transport cannot bind a WebUI Project.");
    }
  } else if (normalizedTransport === "manual") {
    if (input.purpose !== undefined && input.purpose !== "review_loop") {
      throw new Error(`manual_purpose_unsupported: manual transport only supports purpose="review_loop" (got "${input.purpose}").`);
    }
    if (input.settlementMode !== undefined && input.settlementMode !== "reviewer_only") {
      throw new Error(`manual_settlement_mode_unsupported: manual transport only supports settlementMode="reviewer_only" (got "${input.settlementMode}").`);
    }
    if (input.mode !== undefined && input.mode !== "isolated_review") {
      throw new Error(`manual_mode_unsupported: manual transport only supports mode="isolated_review" (got "${input.mode}").`);
    }
    if (input.webuiProvider !== undefined) {
      throw new Error(`manual_provider_unsupported: manual transport cannot specify webuiProvider="${input.webuiProvider}".`);
    }
    if (input.webuiProjectBindingId !== undefined) {
      throw new Error("manual_project_binding_unsupported: manual transport cannot bind a WebUI Project.");
    }
  }

  const hasProjectBinding = Boolean(effectiveProjectBindingId);
  const nativeProviderCaps = normalizedTransport === "native_cdp"
    ? providers.getCapabilities(effectiveProvider ?? "chatgpt")
    : undefined;
  const supportsPersistentSessionThread = Boolean(nativeProviderCaps?.supportsPersistentSessionThread);
  const existingWebUiMode: WebUiConversationMode | undefined = existingRoute?.mode === "isolated_invocation" ? "isolated_review" : existingRoute?.mode;
  const resolvedMode: WebUiConversationMode = effectiveMode ?? (input.deliveryTransport && input.deliveryTransport !== existingRoute?.deliveryTransport
    ? resolveDefaultConversationMode({ transport: normalizedTransport, hasProjectBinding, supportsPersistentSessionThread })
    : existingWebUiMode ?? resolveDefaultConversationMode({ transport: normalizedTransport, hasProjectBinding, supportsPersistentSessionThread }));

  const resolvedSettlementMode: ReviewSettlementMode =
    effectiveSettlementMode
    ?? (normalizedTransport === "native_cdp"
      ? (existingRoute?.deliveryTransport === "native_cdp" ? existingRoute.settlementMode : "reviewer_only")
      : "reviewer_only");

  const resolvedMaxRounds =
    input.maxReviewRounds
    ?? existingRoute?.maxReviewRounds
    ?? resolveDefaultMaxRounds(purpose);

  if (normalizedTransport === "mcp_app") {
    const candidateVerified = input.resolveVerifiedReviewerContext?.(resolvedMode) ?? input.verifiedReviewerContext;
    const verifiedCtx = isVerifiedReviewerContext(candidateVerified) ? candidateVerified : undefined;
    const requireCtx = input.requireInteractiveReviewerContext !== false;
    const mcpMode: "pinned_conversation" | "isolated_review" =
      resolvedMode === "persistent_project_thread" || resolvedMode === "persistent_session_thread"
        ? "pinned_conversation"
        : resolvedMode;

    if (requireCtx && !verifiedCtx) {
      throw new Error(
        "mcp_app_reviewer_context_required: MCP App interactive review transport requires a server-issued VerifiedReviewerContext (raw context strings cannot activate an interactive route).",
      );
    }

    if (verifiedCtx) {
      const spec = normalizeAndValidateReviewRouteSpec({
        transport: "mcp_app",
        purpose: "review_loop",
        settlementMode: "reviewer_only",
        mode: mcpMode,
        ownerPrincipalId: input.ownerPrincipalId,
        ownerContextId: verifiedCtx.contextId,
        reviewerPrincipalId: verifiedCtx.principalId,
        reviewerContextId: verifiedCtx.contextId,
        maxReviewRounds: resolvedMaxRounds,
        pinnedConversationId: input.pinnedConversationId ?? existingRoute?.pinnedConversationId,
      }, providers);
      return { spec, materializePausedPendingActivation: false };
    }

    // Explicit `requireInteractiveReviewerContext: false` without a verified context:
    // NEVER allow the route to become active; materialize it as paused (non-dispatchable)
    // pending explicit authorized activation.
    return {
      spec: {
        transport: "mcp_app",
        purpose: "review_loop",
        settlementMode: "reviewer_only",
        mode: mcpMode,
        ownerPrincipalId: input.ownerPrincipalId.trim() || "owner",
        ownerContextId: input.ownerContextId.trim() || "pending-activation",
        reviewerPrincipalId: (input.reviewerPrincipalId ?? input.ownerPrincipalId).trim(),
        reviewerContextId: "",
        maxReviewRounds: resolvedMaxRounds,
        pinnedConversationId: input.pinnedConversationId ?? existingRoute?.pinnedConversationId,
      },
      materializePausedPendingActivation: true,
    };
  }

  if (normalizedTransport === "native_cdp") {
    const projectBinding: VerifiedProjectBindingRef | undefined = effectiveProjectBindingId
      ? {
        id: effectiveProjectBindingId,
        revision: effectiveProjectBindingRevision ?? 0,
        provider: effectiveProvider ?? "chatgpt",
        browserProfileId: effectiveBrowserProfileId ?? "",
      }
      : undefined;
    if (projectBinding && (!Number.isInteger(projectBinding.revision) || projectBinding.revision < 1)) {
      throw new Error("Project-bound review routes require an explicit webuiProjectBindingRevision.");
    }
    const spec = normalizeAndValidateReviewRouteSpec({
      transport: "native_cdp",
      purpose,
      settlementMode: resolvedSettlementMode,
      provider: effectiveProvider ?? "chatgpt",
      browserProfileId: effectiveBrowserProfileId ?? "",
      mode: resolvedMode,
      ownerPrincipalId: input.ownerPrincipalId,
      ownerContextId: input.ownerContextId,
      maxReviewRounds: resolvedMaxRounds,
      ...(projectBinding ? { projectBinding } : {}),
      ...(input.pinnedTargetId?.trim() ? { pinnedTargetId: input.pinnedTargetId.trim() } : {}),
    }, providers);
    return { spec, materializePausedPendingActivation: false };
  }

  const spec = normalizeAndValidateReviewRouteSpec({
    transport: "manual",
    purpose: "review_loop",
    settlementMode: "reviewer_only",
    mode: "isolated_review",
    ownerPrincipalId: input.ownerPrincipalId,
    ownerContextId: input.ownerContextId,
    maxReviewRounds: resolvedMaxRounds,
  }, providers);
  return { spec, materializePausedPendingActivation: false };
}
