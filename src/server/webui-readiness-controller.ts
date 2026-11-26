/**
 * Internal WebUI readiness controller (`/internal/webui-readyz`).
 *
 * Evaluates provider-scoped and route/mode-aware readiness across five
 * independent layers:
 *   1. browserTransportReady
 *   2. providerAuthReady
 *   3. toolSurfaceReady
 *   4. projectPolicyReady (required ONLY when the route mode requires Project policy)
 *   5. workerDispatchReady
 *
 * Example:
 *  - `?provider=gemini&mode=isolated_review` requires browser + Gemini auth +
 *    Gemini catalog + worker dispatch; Project adapter is NOT required.
 *  - `?provider=chatgpt&mode=persistent_project_thread` additionally requires
 *    Project policy support + Project adapter + clean Project binding state.
 */
import type { Request, Response } from "express";
import { resolveConfiguredWebUiReturnPath, type ServerConfig } from "../config.js";
import type { DatabaseHandle } from "../db/client.js";
import type { AgentRegistryManager } from "../acp-registry.js";
import type { WebUiProjectService } from "../webui-projects/service.js";
import type { WebUiConversationMode } from "../webui-projects/types.js";
import type { RuntimeQualificationReceiptStore } from "../qualification/runtime-receipts.js";
import { deriveWebUiSubjectFingerprint, normalizeWebUiSubjectMaterial, type WebUiSubjectMaterial } from "../qualification/runtime-qualification.js";
import type { WebUiToolSurfaceAuthority } from "../webui/tool-surface-authority.js";
import { resolveWorkspaceProjectIdForSession } from "../webui/review-context-resolver.js";
import { createDefaultWebUiProviderRegistry } from "../review-browser/provider-registry.js";
import type { WebUiProviderRegistry } from "../review-browser/provider-driver.js";
import { resolveDefaultConversationMode } from "../review-routing/defaults.js";
import { requestIp } from "../logger.js";
import { constantTimeStringEqual } from "../mcp/workspace-server.js";

export interface WebUiReadinessControllerDeps {
  config: ServerConfig;
  database?: DatabaseHandle;
  effectiveBuildId?: string;
  workspaceAppBuildId?: string;
  currentToolSurfaceVersion: () => string;
  currentWebUiSubjectMaterial: (
    provider?: string,
    workspaceSessionId?: string,
    options?: {
      conversationMode?: WebUiConversationMode;
      settlementMode?: "reviewer_only" | "delivery_scoped_client";
      returnPathPrincipalId?: string;
      connectorIdentity?: string;
    },
  ) => WebUiSubjectMaterial;
  qualificationReceipts: RuntimeQualificationReceiptStore;
  toolSurfaceAuthority: WebUiToolSurfaceAuthority;
  webuiProjectService: WebUiProjectService;
  providers?: Pick<WebUiProviderRegistry, "getCapabilities">;
  reviewBrowserController?: unknown;
  agentRegistry?: Pick<AgentRegistryManager, "listAlive">;
  isReviewSubsystemHealthy: () => boolean;
}

function parseModeQuery(raw: unknown): WebUiConversationMode | undefined {
  if (
    raw === "isolated_review"
    || raw === "persistent_session_thread"
    || raw === "persistent_project_thread"
    || raw === "pinned_conversation"
  ) {
    return raw;
  }
  return undefined;
}

export function createWebUiReadinessHandler(deps: WebUiReadinessControllerDeps) {
  const providers = deps.providers ?? createDefaultWebUiProviderRegistry();

  return async (req: Request, res: Response) => {
    const ip = requestIp(req, deps.config.logging.trustProxy) || "";
    const isLoopback = !ip || ip.startsWith("127.") || ip.startsWith("::1") || ip === "::ffff:127.0.0.1";
    if (!isLoopback) {
      return res.status(403).json({ ok: false, error: "Forbidden: loopback-only" });
    }

    const webuiToken = req.header("x-kontrol-webui-reviewer-token")?.trim();
    const authHeader = req.header("authorization")?.trim();
    const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
    const diagHeader = req.header("x-kontrol-diagnostics")?.trim();

    const isWebuiAuth = Boolean(deps.config.webuiReviewerSecret && webuiToken && constantTimeStringEqual(webuiToken, deps.config.webuiReviewerSecret));
    const isOwnerAuth = Boolean(deps.config.oauth.ownerToken && bearerToken && constantTimeStringEqual(bearerToken, deps.config.oauth.ownerToken));
    const isDiagAuth = Boolean(deps.config.diagnosticsSecret && diagHeader && constantTimeStringEqual(diagHeader, deps.config.diagnosticsSecret));

    if (!isWebuiAuth && !isOwnerAuth && !isDiagAuth) {
      return res.status(403).json({
        ok: false,
        error: "Forbidden: valid WebUI reviewer, owner, or diagnostics credential required",
      });
    }

    const rawProviderQuery = typeof req.query?.provider === "string" ? req.query.provider : req.header("x-kontrol-webui-provider");
    const requestedProvider = deps.toolSurfaceAuthority.normalizeProvider(rawProviderQuery);
    const requestedWorkspaceSessionId = typeof req.query?.workspaceSessionId === "string"
      ? req.query.workspaceSessionId.trim() || undefined
      : undefined;
    const explicitMode = parseModeQuery(typeof req.query?.mode === "string" ? req.query.mode.trim() : undefined);
    const rawSettlementMode = typeof req.query?.settlementMode === "string" ? req.query.settlementMode.trim() : undefined;
    const evaluatedSettlementMode: "reviewer_only" | "delivery_scoped_client" =
      rawSettlementMode === "delivery_scoped_client"
        ? "delivery_scoped_client"
        : rawSettlementMode === "reviewer_only"
          ? "reviewer_only"
          : (deps.config.webuiSettlementMode ?? "reviewer_only");

    const providerCaps = providers.getCapabilities(requestedProvider);
    const providerSupportsNativeReview = Boolean(providerCaps?.supportsNativeReviewDelivery);
    const providerSupportsProjectPolicy = Boolean(providerCaps?.supportsProjectPolicy);
    const providerSupportsPinnedBinding = Boolean(providerCaps?.supportsPinnedConversationBinding);
    const providerSupportsPersistentSessionThread = Boolean(providerCaps?.supportsPersistentSessionThread);

    // Effective evaluated mode: honor explicit `?mode=...`, else consume the
    // canonical `resolveDefaultConversationMode` policy.
    const evaluatedMode: WebUiConversationMode =
      explicitMode
      ?? resolveDefaultConversationMode({
        transport: "native_cdp",
        hasProjectBinding: providerSupportsProjectPolicy,
        supportsPersistentSessionThread: providerSupportsPersistentSessionThread,
      });
    const projectPolicyRequired = evaluatedMode === "persistent_project_thread";

    const resolved = deps.webuiProjectService.resolveBrowserProfile(undefined, {
      requireAuthenticated: false,
      provider: requestedProvider,
    });
    const configuredReturnPath = resolveConfiguredWebUiReturnPath(deps.config, requestedProvider);
    const requestedPrincipalId =
      (typeof req.query?.principalId === "string" ? req.query.principalId.trim() || undefined : undefined)
      ?? (evaluatedSettlementMode === "delivery_scoped_client" ? configuredReturnPath.authenticatedPrincipalId : undefined);
    const requestedConnectorId =
      (typeof req.query?.connectorIdentity === "string" ? req.query.connectorIdentity.trim() || undefined : undefined)
      ?? (evaluatedSettlementMode === "delivery_scoped_client" ? configuredReturnPath.connectorIdentity : undefined);
    const toolSurfaceStatus = deps.toolSurfaceAuthority.inspectStatus(requestedProvider, {
      settlementMode: evaluatedSettlementMode,
      ...(requestedPrincipalId ? { authenticatedPrincipalId: requestedPrincipalId } : {}),
      ...(requestedConnectorId ? { connectorIdentity: requestedConnectorId } : {}),
    });
    const toolSurfaceAssurance = toolSurfaceStatus.assurance;

    let scopedWorkspaceProjectId: string | undefined;
    if (requestedWorkspaceSessionId && deps.database) {
      const resolvedProject = resolveWorkspaceProjectIdForSession(deps.database, requestedWorkspaceSessionId);
      if (resolvedProject.ok) {
        scopedWorkspaceProjectId = resolvedProject.workspaceProjectId;
      }
    }
    const relevantBindings = deps.webuiProjectService.listReadinessRelevantBindings({
      provider: requestedProvider,
      ...(scopedWorkspaceProjectId ? { workspaceProjectId: scopedWorkspaceProjectId } : {}),
    });
    const unresolvedBindings = relevantBindings.filter(
      (b) => b.status === "uncertain" || b.status === "verification_pending" || b.status === "provisioning",
    );
    const hasUnresolvedBindings = unresolvedBindings.length > 0;
    const hasAmbiguousProfile = !resolved.ok && resolved.code === "webui_profile_ambiguous";
    const aliveAgents = deps.agentRegistry ? deps.agentRegistry.listAlive() : [];
    const atLeastOneDispatchableWorker = aliveAgents.some((a) => a.role === "agent" && a.alive);

    const webuiSubject = deps.currentWebUiSubjectMaterial(requestedProvider, requestedWorkspaceSessionId, {
      ...(explicitMode ? { conversationMode: explicitMode } : {}),
      settlementMode: evaluatedSettlementMode,
      ...(evaluatedSettlementMode === "delivery_scoped_client" ? {
        returnPathPrincipalId: toolSurfaceStatus.returnPathIdentity.authenticatedPrincipalId || requestedPrincipalId,
        connectorIdentity: toolSurfaceStatus.returnPathIdentity.connectorIdentity || requestedConnectorId,
      } : {}),
    });
    const webuiSubjectFp = deps.effectiveBuildId ? deriveWebUiSubjectFingerprint(webuiSubject) : undefined;
    const toolSurfaceVersion = deps.currentToolSurfaceVersion();
    const qualifiedByReceipt = Boolean(
      deps.effectiveBuildId
      && webuiSubjectFp
      && deps.qualificationReceipts.current({
        kind: "webui_round_trip",
        buildId: deps.effectiveBuildId,
        subjectFingerprint: webuiSubjectFp,
        toolSurfaceVersion,
      }),
    );

    const noUnresolvedProjectBindingState = !hasAmbiguousProfile && !hasUnresolvedBindings;
    const browserControllerAvailable = Boolean(deps.reviewBrowserController);
    const configuredProfileExists = resolved.ok;
    const profileAuthenticated = resolved.ok && resolved.authState === "authenticated";
    const projectAdapterAvailable = deps.webuiProjectService.hasBrowserAdapter;
    const webuiReviewerTokenAccepted = Boolean(deps.config.webuiReviewerSecret && deps.config.webuiReviewerSecret.length >= 32);
    const toolCatalogDiscovered = toolSurfaceAssurance === "discovered_current" || toolSurfaceAssurance === "qualified";
    const reviewSubsystemHealthy = deps.isReviewSubsystemHealthy();

    const readinessLayers = {
      browserTransportReady: browserControllerAvailable && providerSupportsNativeReview,
      providerAuthReady: configuredProfileExists && profileAuthenticated,
      toolSurfaceReady: evaluatedSettlementMode === "delivery_scoped_client"
        ? toolCatalogDiscovered
        : (webuiReviewerTokenAccepted && toolCatalogDiscovered),
      projectPolicyReady: projectPolicyRequired
        ? (providerSupportsProjectPolicy && projectAdapterAvailable && noUnresolvedProjectBindingState)
        : noUnresolvedProjectBindingState,
      workerDispatchReady: atLeastOneDispatchableWorker && reviewSubsystemHealthy,
    };

    const catalogAssurance = {
      settlementMode: evaluatedSettlementMode,
      returnPathIdentity: toolSurfaceStatus.returnPathIdentity,
      catalogDiscovered: toolSurfaceStatus.catalogDiscovered,
      catalogCompatible: toolSurfaceStatus.catalogCompatible,
      returnPathAuthenticated: toolSurfaceStatus.returnPathAuthenticated,
      protocolRoundTripQualified: qualifiedByReceipt,
      discoverySource: toolSurfaceStatus.discoverySource,
      explicitCatalogAccepted: toolSurfaceStatus.explicitCatalogAccepted,
    };

    const signals = {
      browserControllerAvailable,
      providerSupportsNativeReview,
      providerSupportsProjectPolicy,
      providerSupportsPinnedBinding,
      providerSupportsPersistentSessionThread,
      configuredProfileExists,
      profileAuthenticated,
      projectAdapterAvailable,
      projectPolicyRequired,
      webuiReviewerTokenAccepted,
      toolCatalogDiscovered,
      toolCatalogDiscoverySource: toolSurfaceStatus.discoverySource,
      // Honest separation: true ONLY when the optional Kontrol catalog-ack extension was explicitly accepted.
      // Never inferred from standards-compatible tools/list discovery (`discovered_current`).
      toolCatalogAccepted: toolSurfaceStatus.explicitCatalogAccepted,
      webuiRoundTripQualified: qualifiedByReceipt,
      atLeastOneDispatchableWorker,
      reviewSubsystemHealthy,
      noUnresolvedProjectBindingState,
    };

    const failures: string[] = [];
    if (!signals.browserControllerAvailable) failures.push("Browser controller is unavailable (reviewBrowserController uninitialized)");
    if (!signals.providerSupportsNativeReview) failures.push(`WebUI provider "${requestedProvider}" does not support native review delivery`);
    if (evaluatedMode === "pinned_conversation" && !signals.providerSupportsPinnedBinding) {
      failures.push(`WebUI provider "${requestedProvider}" does not support pinned_conversation binding`);
    }
    if (evaluatedMode === "persistent_session_thread" && !signals.providerSupportsPersistentSessionThread) {
      failures.push(`WebUI provider "${requestedProvider}" does not support persistent_session_thread binding`);
    }
    if (!signals.configuredProfileExists) failures.push(`Configured WebUI browser profile does not exist for provider "${requestedProvider}"`);
    if (!signals.profileAuthenticated) failures.push(`Configured WebUI browser profile is not authenticated for provider "${requestedProvider}"`);
    if (projectPolicyRequired) {
      if (!signals.providerSupportsProjectPolicy) {
        failures.push(`WebUI provider "${requestedProvider}" does not support Project policy required by mode "${evaluatedMode}"`);
      }
      if (!signals.projectAdapterAvailable) {
        failures.push(`WebUI project policy adapter is unavailable for provider "${requestedProvider}"`);
      }
    }
    if (evaluatedSettlementMode === "reviewer_only" && !signals.webuiReviewerTokenAccepted) {
      failures.push("WebUI reviewer secret is not configured or shorter than 32 characters");
    }
    if (!signals.toolCatalogDiscovered) {
      const expectedConnector = evaluatedSettlementMode === "delivery_scoped_client"
        ? "an authenticated delivery-scoped MCP client session"
        : "a recent authenticated webui_reviewer_token session";
      failures.push(
        toolSurfaceAssurance === "incompatible"
          ? `WebUI tool catalog handshake is incompatible for provider "${requestedProvider}" (${evaluatedSettlementMode}, assurance: incompatible)`
          : `WebUI tool catalog has not been discovered by ${expectedConnector} for provider "${requestedProvider}" (assurance: ${toolSurfaceAssurance})`,
      );
    }
    if (!signals.atLeastOneDispatchableWorker) failures.push("No alive worker agent registered with role='agent'");
    if (!signals.reviewSubsystemHealthy) failures.push("Review subsystem is not healthy");
    if ((projectPolicyRequired || hasAmbiguousProfile || hasUnresolvedBindings) && !signals.noUnresolvedProjectBindingState) {
      const reasons: string[] = [];
      if (hasAmbiguousProfile) reasons.push("ambiguous browser profile");
      if (hasUnresolvedBindings) {
        const statuses = [...new Set(unresolvedBindings.map((b) => b.status))].sort().join(", ");
        reasons.push(`unresolved binding state (${statuses})`);
      }
      failures.push(`Unresolved WebUI Project binding state detected: ${reasons.join("; ")}`);
    }

    const ready = failures.length === 0;
    res.setHeader("Cache-Control", "no-store");
    res.status(ready ? 200 : 503).json({
      ok: ready,
      ready,
      qualified: qualifiedByReceipt,
      provider: requestedProvider,
      mode: evaluatedMode,
      settlementMode: evaluatedSettlementMode,
      buildId: deps.effectiveBuildId,
      workspaceAppBuildId: deps.workspaceAppBuildId,
      toolSurfaceVersion,
      toolSurfaceAssurance,
      catalogAssurance,
      webuiSubjectFingerprint: webuiSubjectFp,
      webuiSubject: normalizeWebUiSubjectMaterial(webuiSubject),
      readinessLayers,
      signals,
      recentDiscoveryDiagnostics: deps.toolSurfaceAuthority.listDiscoveryDiagnostics(),
      failures,
    });
  };
}
