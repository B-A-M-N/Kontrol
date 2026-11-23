/**
 * Internal WebUI readiness controller (`/internal/webui-readyz`).
 *
 * Extracted from `src/server.ts` so the server composition root delegates
 * provider-scoped WebUI readiness evaluation to one bounded controller.
 */
import type { Request, Response } from "express";
import type { ServerConfig } from "../config.js";
import type { DatabaseHandle } from "../db/client.js";
import type { AgentRegistryManager } from "../acp-registry.js";
import type { WebUiProjectService } from "../webui-projects/service.js";
import type { RuntimeQualificationReceiptStore } from "../qualification/runtime-receipts.js";
import { deriveWebUiSubjectFingerprint, type WebUiSubjectMaterial } from "../qualification/runtime-qualification.js";
import type { WebUiToolSurfaceAuthority } from "../webui/tool-surface-authority.js";
import { resolveWorkspaceProjectIdForSession } from "../webui/review-context-resolver.js";
import { requestIp } from "../logger.js";
import { constantTimeStringEqual } from "../mcp/workspace-server.js";

export interface WebUiReadinessControllerDeps {
  config: ServerConfig;
  database?: DatabaseHandle;
  effectiveBuildId?: string;
  workspaceAppBuildId?: string;
  currentToolSurfaceVersion: () => string;
  currentWebUiSubjectMaterial: (provider?: string, workspaceSessionId?: string) => WebUiSubjectMaterial;
  qualificationReceipts: RuntimeQualificationReceiptStore;
  toolSurfaceAuthority: WebUiToolSurfaceAuthority;
  webuiProjectService: WebUiProjectService;
  reviewBrowserController?: unknown;
  agentRegistry?: Pick<AgentRegistryManager, "listAlive">;
  isReviewSubsystemHealthy: () => boolean;
}

export function createWebUiReadinessHandler(deps: WebUiReadinessControllerDeps) {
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
    const resolved = deps.webuiProjectService.resolveBrowserProfile(undefined, {
      requireAuthenticated: false,
      provider: requestedProvider,
    });
    const toolSurfaceStatus = deps.toolSurfaceAuthority.inspectStatus(requestedProvider);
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

    const webuiSubject = deps.currentWebUiSubjectMaterial(requestedProvider, requestedWorkspaceSessionId);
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
    const signals = {
      browserControllerAvailable: Boolean(deps.reviewBrowserController),
      configuredProfileExists: resolved.ok,
      profileAuthenticated: resolved.ok && resolved.authState === "authenticated",
      projectAdapterAvailable: deps.webuiProjectService.hasBrowserAdapter,
      webuiReviewerTokenAccepted: Boolean(deps.config.webuiReviewerSecret && deps.config.webuiReviewerSecret.length >= 32),
      toolCatalogDiscovered: toolSurfaceAssurance === "discovered_current" || toolSurfaceAssurance === "qualified",
      toolCatalogDiscoverySource: toolSurfaceStatus.discoverySource,
      // Honest separation: true ONLY when the optional Kontrol catalog-ack extension was explicitly accepted.
      // Never inferred from standards-compatible tools/list discovery (`discovered_current`).
      toolCatalogAccepted: toolSurfaceStatus.explicitCatalogAccepted,
      webuiRoundTripQualified: qualifiedByReceipt,
      atLeastOneDispatchableWorker,
      reviewSubsystemHealthy: deps.isReviewSubsystemHealthy(),
      noUnresolvedProjectBindingState,
    };

    const failures: string[] = [];
    if (!signals.browserControllerAvailable) failures.push("Browser controller is unavailable (reviewBrowserController uninitialized)");
    if (!signals.configuredProfileExists) failures.push("Configured WebUI browser profile does not exist");
    if (!signals.profileAuthenticated) failures.push("Configured WebUI browser profile is not authenticated");
    if (!signals.projectAdapterAvailable) failures.push("ChatGPT project driver adapter is unavailable");
    if (!signals.webuiReviewerTokenAccepted) failures.push("WebUI reviewer secret is not configured or shorter than 32 characters");
    if (!signals.toolCatalogDiscovered) {
      failures.push(
        toolSurfaceAssurance === "incompatible"
          ? "WebUI tool catalog handshake is incompatible (assurance: incompatible)"
          : `WebUI tool catalog has not been discovered by a recent authenticated webui_reviewer_token session (assurance: ${toolSurfaceAssurance})`,
      );
    }
    if (!signals.atLeastOneDispatchableWorker) failures.push("No alive worker agent registered with role='agent'");
    if (!signals.reviewSubsystemHealthy) failures.push("Review subsystem is not healthy");
    if (!signals.noUnresolvedProjectBindingState) {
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
      buildId: deps.effectiveBuildId,
      workspaceAppBuildId: deps.workspaceAppBuildId,
      toolSurfaceVersion,
      toolSurfaceAssurance,
      webuiSubjectFingerprint: webuiSubjectFp,
      webuiSubject,
      signals,
      failures,
    });
  };
}
