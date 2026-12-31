/**
 * Shared reviewed-client admission policy & route preset resolution (P0-1).
 *
 * Uses the exact same policy semantics as `resolveDispatchPolicy` in
 * `src/bridge/dispatch/intent.ts` so `start_work_session` and delegated
 * dispatch never disagree on completion policy, workflow mode, or report depth.
 */
import type { BridgeConfig } from "../bridge/context.js";
import { resolveDispatchPolicy } from "../bridge/dispatch/intent.js";
import { prepareReviewRoute, type PreparedReviewRoutePlan } from "../bridge/dispatch/review-route-planner.js";
import type { CompletionPolicy, ReportDepth, WorkflowMode } from "../work-sessions/types.js";
import { requiresReviewerApproval } from "../work-sessions/types.js";
import { createWorkspaceReviewPresetStore } from "./workspace-preset-store.js";
import type { ReviewTargetKind, WorkspaceReviewPreset } from "./types.js";
import { resolveReviewContextForWorkspace } from "../webui/review-context-resolver.js";
import { materializeReviewRoute } from "../review-routing/materializer.js";
import { resolveConfiguredWebUiReturnPath } from "../config.js";
import { resolveVerifiedReviewerContext, reviewOwnerContextId } from "../bridge/shared.js";

export interface StartSessionAdmissionInput {
  workspaceId: string;
  title?: string;
  task?: string;
  reportDepth?: ReportDepth;
  completionPolicy?: CompletionPolicy;
  workflowMode?: WorkflowMode;
  reviewTarget?: ReviewTargetKind;
  routePreset?: string;
}

export type ResolvedAdmissionContract =
  | {
      ok: true;
      completionPolicy: CompletionPolicy;
      workflowMode: WorkflowMode;
      reportDepth?: ReportDepth;
      requireCompleteReport: boolean;
      reviewTarget?: ReviewTargetKind;
      deliveryRequirement: "none" | "reviewer_route_required" | "webui_route_required";
      preset?: WorkspaceReviewPreset;
      routePlan?: PreparedReviewRoutePlan;
    }
  | {
      ok: false;
      code: string;
      message: string;
      ownerAction?: string;
    };

/**
 * Resolve completion policy, workflow mode, reporting contract, and optional
 * required review route BEFORE starting a SQLite transaction.
 * Remote preflight happens here (outside SQLite transaction); version checks
 * are re-verified inside the commit transaction.
 */
export async function resolveStartSessionAdmission(
  config: BridgeConfig,
  input: StartSessionAdmissionInput,
): Promise<ResolvedAdmissionContract> {
  // Corrective Review C: Apply the EXACT same task/full-report/policy constraints
  // to EVERY enforced client entry (reviewTarget, routePreset, OR explicit kontrol_enforced).
  const isReviewedClientPath = Boolean(
    input.reviewTarget
    || input.routePreset
    || input.workflowMode === "kontrol_enforced",
  );
  const requestedTarget: ReviewTargetKind | undefined = input.reviewTarget
    ?? (input.routePreset ? "webui" : undefined);

  if (isReviewedClientPath) {
    // Reject contradictory inputs up front.
    if (input.completionPolicy === "agent_completion") {
      return {
        ok: false,
        code: "contradictory_admission_policy",
        message: "Enforced reviewed-client admission requires reviewer_approval_required; agent_completion is not permitted.",
      };
    }
    if (input.workflowMode === "direct") {
      return {
        ok: false,
        code: "contradictory_workflow_mode",
        message: "reviewTarget/routePreset requires workflowMode='kontrol_enforced'; 'direct' is contradictory.",
      };
    }
    if (input.reportDepth === "brief") {
      return {
        ok: false,
        code: "contradictory_report_depth",
        message: "Enforced reviewed-client work requires full implementation reporting (reportDepth='full'); 'brief' is not permitted.",
      };
    }
    if (!input.task?.trim()) {
      return {
        ok: false,
        code: "task_contract_required",
        message: "Enforced reviewed-client admission requires a nonempty task description to bind the task contract.",
      };
    }
  }

  // Use the shared canonical policy resolver from dispatch/intent.ts.
  // For ordinary direct starts without reviewTarget/routePreset/workflowMode,
  // preserve the direct default (`agent_completion` + `direct`) while still
  // enforcing `kontrol_enforced` consistency when explicitly requested.
  const policyResolution = isReviewedClientPath
    ? resolveDispatchPolicy({
        completionPolicy: input.completionPolicy ?? "reviewer_approval_required",
        disallowAgentCompletion: true,
        workflowMode: "kontrol_enforced",
      })
    : input.workflowMode === "kontrol_enforced"
      ? resolveDispatchPolicy({
          completionPolicy: input.completionPolicy,
          disallowAgentCompletion: true,
          workflowMode: "kontrol_enforced",
        })
      : {
          ok: true as const,
          completionPolicy: input.completionPolicy ?? ("agent_completion" as CompletionPolicy),
          workflowMode: (input.workflowMode ?? "direct") as WorkflowMode,
        };

  if (!policyResolution.ok) {
    return {
      ok: false,
      code: "invalid_admission_policy",
      message: policyResolution.message,
    };
  }

  const effectivePolicy = policyResolution.completionPolicy;
  const effectiveMode = policyResolution.workflowMode ?? "direct";
  const effectiveReportDepth: ReportDepth | undefined = isReviewedClientPath
    ? "full"
    : input.reportDepth;
  const requireCompleteReport = isReviewedClientPath || effectiveReportDepth === "full";

  // Note: legacy `webui_approval_required` alias expresses reviewer approval
  // ONLY — it does NOT silently select a browser unless `reviewTarget='webui'`
  // or an explicit preset is requested.
  if (!isReviewedClientPath) {
    return {
      ok: true,
      completionPolicy: effectivePolicy,
      workflowMode: effectiveMode,
      reportDepth: effectiveReportDepth,
      requireCompleteReport,
      deliveryRequirement: requiresReviewerApproval(effectivePolicy) && effectiveMode === "kontrol_enforced"
        ? "reviewer_route_required"
        : "none",
    };
  }

  if (!config.db || !config.reviewRoutes) {
    return {
      ok: false,
      code: "review_routing_unavailable",
      message: "Review routing is unavailable on this server; cannot admit enforced reviewed-client work.",
      ownerAction: "Enable durable review routing on the Kontrol server before starting enforced reviewed-client sessions.",
    };
  }

  // Resolve owner-authorized workspace review preset (if configured).
  // Corrective Review C: Completely ignore inactive (`status !== "active"`)
  // presets — NEVER borrow an inactive preset's principal, provider, or binding!
  const presetStore = createWorkspaceReviewPresetStore(config.db);
  const presetName = input.routePreset?.trim() || "default";
  const rawPreset = presetStore.getPresetForWorkspace(input.workspaceId, presetName);
  const activePreset = rawPreset && rawPreset.status === "active" ? rawPreset : undefined;

  if (input.routePreset && !activePreset) {
    const inactiveHint = rawPreset && rawPreset.status !== "active"
      ? ` (preset "${presetName}" exists at revision ${rawPreset.revision} but is ${rawPreset.status})`
      : "";
    return {
      ok: false,
      code: "workspace_review_preset_missing",
      message: `Owner-authorized workspace review preset "${presetName}" is not configured or active for workspace ${input.workspaceId}${inactiveHint}.`,
      ownerAction: `Have an authenticated workspace owner run configure_workspace_review_preset(workspaceId="${input.workspaceId}", presetName="${presetName}", reviewTarget="${requestedTarget ?? "webui"}", status="active") first.`,
    };
  }

  if (activePreset && input.reviewTarget && activePreset.reviewTarget !== input.reviewTarget) {
    return {
      ok: false,
      code: "review_target_preset_mismatch",
      message: `Requested reviewTarget="${input.reviewTarget}" conflicts with active workspace preset "${activePreset.presetName}" (${activePreset.reviewTarget}).`,
      ownerAction: "Use a matching reviewTarget or have an owner update the workspace review preset.",
    };
  }

  const effectiveTarget: ReviewTargetKind = activePreset
    ? activePreset.reviewTarget
    : (requestedTarget ?? "native_reviewer");

  if (effectiveTarget === "webui") {
    // Revalidate workspace WebUI project binding & isolation/sharing rules
    // via canonical `resolveReviewContextForWorkspace`.
    const requestedProvider = activePreset?.webuiProvider as import("../webui-projects/types.js").WebUiProjectProvider | undefined;
    const ownerPrincipalForPreset = activePreset?.ownerPrincipalId;
    const resolvedCtx = resolveReviewContextForWorkspace({
      database: config.db,
      workspaceSessionId: input.workspaceId,
      ...(requestedProvider ? { requestedProvider } : {}),
      ...(ownerPrincipalForPreset ? { actingPrincipalId: ownerPrincipalForPreset } : {}),
      requireVerifiedIsolation: true,
      requirePrivateSharing: true,
    });

    if (!resolvedCtx.ok) {
      return {
        ok: false,
        code: resolvedCtx.code,
        message: `Required WebUI review target cannot be admitted (${resolvedCtx.code}): ${resolvedCtx.message}`,
        ownerAction: "Have an authenticated owner attach or repair a verified private isolated WebUI project binding for this workspace.",
      };
    }

    if (activePreset?.webuiProjectBindingId && resolvedCtx.context.webuiProjectBindingId !== activePreset.webuiProjectBindingId) {
      return {
        ok: false,
        code: "webui_preset_binding_mismatch",
        message: `Workspace review preset "${activePreset.presetName}" references WebUI binding ${activePreset.webuiProjectBindingId}, which does not match the current resolved workspace binding.`,
        ownerAction: "Have an owner update the workspace review preset to the current verified WebUI binding.",
      };
    }
    if (
      activePreset?.webuiProjectBindingRevision !== undefined
      && resolvedCtx.context.webuiProjectBindingRevision !== activePreset.webuiProjectBindingRevision
    ) {
      return {
        ok: false,
        code: "webui_preset_binding_revision_stale",
        message: `Workspace review preset "${activePreset.presetName}" expects binding revision ${activePreset.webuiProjectBindingRevision}, but current binding is at revision ${resolvedCtx.context.webuiProjectBindingRevision ?? "unknown"}.`,
        ownerAction: "Have an owner re-authorize the workspace review preset against the latest WebUI binding revision.",
      };
    }

    if (!resolvedCtx.context.hasExistingVerifiedBinding) {
      // Never silently downgrade a required WebUI route to an inline card!
      return {
        ok: false,
        code: "webui_review_route_unconfigured",
        message: `Required WebUI review target is blocked: workspace ${input.workspaceId} has no verified private WebUI project binding and no silent fallback to inline cards is permitted.`,
        ownerAction: "Have an authenticated owner bind a verified private WebUI project and configure a workspace review preset via configure_workspace_review_preset.",
      };
    }

    // Remote preflight outside SQLite transaction via canonical ReviewRoutePlanner.
    const plannerConfig: BridgeConfig = activePreset
      ? {
          ...config,
          principalId: activePreset.ownerPrincipalId,
        }
      : config;
    const planned = await prepareReviewRoute(plannerConfig, {
      workspaceSessionId: input.workspaceId,
      reviewRouteRequired: true,
      review: {
        transport: activePreset?.deliveryTransport ?? "native_cdp",
        provider: (activePreset?.webuiProvider ?? resolvedCtx.context.provider) as import("../webui-projects/types.js").WebUiProjectProvider | undefined,
        conversationMode: (activePreset?.conversationMode ?? resolvedCtx.context.recommendedConversationMode) as import("../webui-projects/types.js").WebUiConversationMode,
        ...(activePreset?.settlementMode ? { settlementMode: activePreset.settlementMode } : {}),
        ...(activePreset?.maxReviewRounds ? { maxRounds: activePreset.maxReviewRounds } : {}),
      },
    });
    if (!planned.ok || !planned.plan) {
      return {
        ok: false,
        code: planned.ok ? "webui_route_plan_empty" : planned.code,
        message: planned.ok
          ? "Required WebUI review route plan could not be established."
          : `Required WebUI review preflight failed (${planned.code}): ${planned.message}`,
        ownerAction: "Verify the owner's browser profile authentication, WebUI project isolation, and workspace review preset before retrying.",
      };
    }
    if (planned.plan.kind !== "native_cdp" && planned.plan.kind !== "mcp_app") {
      return {
        ok: false,
        code: "webui_route_transport_invalid",
        message: `Required WebUI review target resolved to unsupported plan kind "${planned.plan.kind}".`,
        ownerAction: "Configure a verified native_cdp or mcp_app WebUI review preset for this workspace.",
      };
    }

    return {
      ok: true,
      completionPolicy: effectivePolicy,
      workflowMode: effectiveMode,
      reportDepth: "full",
      requireCompleteReport: true,
      reviewTarget: "webui",
      deliveryRequirement: "webui_route_required",
      preset: activePreset,
      routePlan: planned.plan,
    };
  }

  // `native_reviewer` target: no browser required; reviewer authority remains
  // transport-independent under native MCP/ACP.
  return {
    ok: true,
    completionPolicy: effectivePolicy,
    workflowMode: effectiveMode,
    reportDepth: "full",
    requireCompleteReport: true,
    reviewTarget: "native_reviewer",
    deliveryRequirement: "reviewer_route_required",
    preset: activePreset,
  };
}

/**
 * Materialize the preflighted review route and return its immutable identity
 * fields for final transaction revalidation and binding.
 */
export async function commitPlannedRouteForSession(
  config: BridgeConfig,
  input: {
    workSessionId: string;
    workspaceSessionId: string;
    plan: PreparedReviewRoutePlan;
    preset?: WorkspaceReviewPreset;
  },
): Promise<{
  routeId: string;
  routeEpoch: number;
  reviewThreadId: string | null;
  status: string;
  mode: string;
  deliveryTransport: string;
  webuiProvider?: string;
  ownerPrincipalId: string;
}> {
  if (!config.reviewRoutes) {
    throw new Error("Review route store is unavailable.");
  }
  const ownerPrincipalId = input.preset?.ownerPrincipalId ?? config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
  const ownerContextId = input.preset?.ownerContextId ?? reviewOwnerContextId(config);

  if (input.plan.kind === "native_cdp") {
    const bp = input.plan.bootstrapPlan;
    const materialized = await materializeReviewRoute(
      {
        database: config.db,
        reviewRoutes: config.reviewRoutes,
        reviewThreads: config.reviewThreads,
        reviewBrowserProfiles: config.reviewBrowserController?.profiles,
        reviewBrowserController: config.reviewBrowserController,
        providers: config.webuiProviders,
        resolveDefaultReturnPath: (prov) =>
          config.serverConfig ? resolveConfiguredWebUiReturnPath(config.serverConfig, prov) : {},
        eventStore: config.eventStore,
      },
      {
        workSessionId: input.workSessionId,
        workspaceSessionId: input.workspaceSessionId,
        enabled: true,
        ownerPrincipalId,
        ownerContextId,
        reviewerPrincipalId: ownerPrincipalId,
        mode: bp.conversationMode,
        deliveryTransport: "native_cdp",
        browserProfileId: bp.browserProfileId,
        webuiProvider: bp.provider,
        webuiProjectBindingId: bp.webuiProjectBindingId,
        webuiProjectBindingRevision: bp.webuiProjectBindingRevision,
        maxReviewRounds: input.plan.maxRounds,
        ...(input.preset?.settlementMode ? { settlementMode: input.preset.settlementMode } : {}),
        requireProfileOwnership: true,
        requireInteractiveReviewerContext: false,
        attachThread: true,
      },
    );
    return {
      routeId: materialized.route.id,
      routeEpoch: materialized.route.routeEpoch,
      reviewThreadId: materialized.thread?.id ?? null,
      status: materialized.route.status,
      mode: materialized.route.mode,
      deliveryTransport: materialized.route.deliveryTransport,
      webuiProvider: materialized.route.webuiProvider,
      ownerPrincipalId: materialized.route.ownerPrincipalId,
    };
  }

  if (input.plan.kind === "mcp_app") {
    const mcpPlan = input.plan;
    const materialized = await materializeReviewRoute(
      {
        database: config.db,
        reviewRoutes: config.reviewRoutes,
        reviewThreads: config.reviewThreads,
        eventStore: config.eventStore,
      },
      {
        workSessionId: input.workSessionId,
        workspaceSessionId: input.workspaceSessionId,
        enabled: true,
        ownerPrincipalId: mcpPlan.ownerPrincipalId,
        ownerContextId: mcpPlan.ownerContextId,
        reviewerPrincipalId: mcpPlan.ownerPrincipalId,
        resolveVerifiedReviewerContext: (resolvedMode) =>
          resolveVerifiedReviewerContext(config, resolvedMode) ?? mcpPlan.verifiedReviewerContext,
        mode: mcpPlan.mode,
        deliveryTransport: "mcp_app",
        maxReviewRounds: mcpPlan.maxRounds,
        pinnedConversationId: mcpPlan.pinnedConversationId,
        requireInteractiveReviewerContext: true,
        attachThread: true,
      },
    );
    return {
      routeId: materialized.route.id,
      routeEpoch: materialized.route.routeEpoch,
      reviewThreadId: materialized.thread?.id ?? null,
      status: materialized.route.status,
      mode: materialized.route.mode,
      deliveryTransport: materialized.route.deliveryTransport,
      webuiProvider: materialized.route.webuiProvider,
      ownerPrincipalId: materialized.route.ownerPrincipalId,
    };
  }

  throw new Error(`Unsupported planned route kind for start_work_session: ${input.plan.kind}`);
}
