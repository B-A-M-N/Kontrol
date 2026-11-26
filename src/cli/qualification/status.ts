/**
 * Live operational qualification status projection (`kontrol qualify status`).
 */
import { join } from "node:path";
import { loadConfig } from "../../config.js";
import { inspectDatabase } from "../../db/client.js";
import { resolveActiveGeneration, type ActiveGenerationResolution } from "../../deployment/active-generation.js";
import { mcpServerVersionFromBuildMeta } from "../../mcp/tool-logging.js";
import {
  evaluateOperationalQualification,
  type OperationalQualificationStatus,
} from "../../qualification/operational-status.js";
import { resolveQualificationContext } from "../../qualification/qualification-context.js";
import { readBuildIdentity, type BuildIdentity } from "../../runtime-identity.js";
import {
  connectReviewerMcp,
  createBudgetedMcpCaller,
  fetchLiveServerIdentity,
  flagValue,
} from "./context.js";
import {
  createQualificationRunBudget,
  resolveQualificationDeadlinePolicy,
} from "./deadline-policy.js";

export interface LiveQualificationIdentity {
  buildId: string;
  toolSurfaceVersion: string;
  workspaceAppBuildId?: string;
  schemaVersion?: number;
  schemaContractOk?: boolean;
}

export interface QualificationIdentityResolution {
  buildId: string;
  toolSurfaceVersion: string;
  workspaceAppBuildId?: string;
  assessmentMode: "live_authenticated" | "offline_artifact";
  identitySource: "authenticated_mcp" | "artifact_build_meta" | "explicit_override";
  diagnostics: string[];
}

function hasExplicitIdentityOverride(args: string[], env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    flagValue(args, "--build-id")
    || flagValue(args, "--tool-surface")
    || env.KONTROL_EXPECTED_BUILD_ID
    || env.KONTROL_EXPECTED_TOOL_SURFACE_VERSION,
  );
}

/**
 * Resolve the identity used to match operational receipts.
 *
 * Live status is authoritative only from the authenticated running service.
 * Local build metadata is corroborating evidence and must never silently
 * replace a live identity with the CLI's own package version.
 */
export function resolveQualificationIdentity(input: {
  args: string[];
  env: NodeJS.ProcessEnv;
  active?: ActiveGenerationResolution;
  buildMeta?: BuildIdentity;
  live?: LiveQualificationIdentity;
}): QualificationIdentityResolution {
  const { args, env, active, buildMeta, live } = input;
  const explicitBuildId = flagValue(args, "--build-id") ?? env.KONTROL_EXPECTED_BUILD_ID;
  const explicitSurface = flagValue(args, "--tool-surface") ?? env.KONTROL_EXPECTED_TOOL_SURFACE_VERSION;
  const diagnostics: string[] = [];
  const artifactSurface = mcpServerVersionFromBuildMeta(buildMeta ?? {});
  const artifactBuildId = active?.buildId ?? buildMeta?.buildId;

  if (live) {
    if (artifactBuildId && artifactBuildId !== live.buildId) {
      diagnostics.push(`qualification_identity_mismatch: active artifact build=${artifactBuildId}, live build=${live.buildId}`);
    }
    if (artifactSurface && artifactSurface !== live.toolSurfaceVersion) {
      diagnostics.push(`qualification_identity_mismatch: artifact surface=${artifactSurface}, live surface=${live.toolSurfaceVersion}`);
    }
    if (buildMeta?.workspaceAppBuildId && live.workspaceAppBuildId
      && buildMeta.workspaceAppBuildId !== live.workspaceAppBuildId) {
      diagnostics.push(`qualification_identity_mismatch: artifact workspace app=${buildMeta.workspaceAppBuildId}, live workspace app=${live.workspaceAppBuildId}`);
    }
    return {
      buildId: live.buildId,
      toolSurfaceVersion: live.toolSurfaceVersion,
      workspaceAppBuildId: live.workspaceAppBuildId ?? buildMeta?.workspaceAppBuildId,
      assessmentMode: "live_authenticated",
      identitySource: "authenticated_mcp",
      diagnostics,
    };
  }

  if (hasExplicitIdentityOverride(args, env)) {
    diagnostics.push("offline_assessment: explicit build/tool-surface override supplied; not a live qualification verdict");
    const buildId = explicitBuildId ?? artifactBuildId ?? "unknown";
    const toolSurfaceVersion = explicitSurface ?? artifactSurface;
    if (!toolSurfaceVersion) {
      throw new Error("Offline qualification assessment requires --tool-surface or an artifact build-meta.json with version and contentSha256.");
    }
    return {
      buildId,
      toolSurfaceVersion,
      workspaceAppBuildId: buildMeta?.workspaceAppBuildId,
      assessmentMode: "offline_artifact",
      identitySource: "explicit_override",
      diagnostics,
    };
  }

  if (artifactSurface) {
    diagnostics.push("offline_assessment: live runtime identity unavailable; evaluated against the installed artifact only");
    return {
      buildId: artifactBuildId ?? "unknown",
      toolSurfaceVersion: artifactSurface,
      workspaceAppBuildId: buildMeta?.workspaceAppBuildId,
      assessmentMode: "offline_artifact",
      identitySource: "artifact_build_meta",
      diagnostics,
    };
  }

  throw new Error("Cannot resolve qualification identity: live runtime identity is unavailable and the local artifact has no content-derived tool-surface identity.");
}

export async function runQualifyStatus(
  args: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Promise<OperationalQualificationStatus & {
  serverReadiness: "READY" | "NOT_READY" | "UNREACHABLE";
  activeGenerationSource?: string;
  assessmentMode: "live_authenticated" | "offline_artifact";
  identitySource: "authenticated_mcp" | "artifact_build_meta" | "explicit_override";
  identityDiagnostics: string[];
  projectionSource?: "server_live_projection" | "local_db_fallback";
  schemaContractOk?: boolean;
  runtimeConfigFingerprint?: string;
}> {
  const config = loadConfig(env);
  const active = resolveActiveGeneration({ stateDir: env.KONTROL_STATE_DIR?.trim() || undefined, env })
    ?? resolveActiveGeneration({ stateDir: config.stateDir, env });
  const effectiveStateDir = env.KONTROL_STATE_DIR?.trim() || active?.stateDir || config.stateDir;
  const buildMeta = active ? readBuildIdentity(join(active.artifactPath, "build-meta.json")) : undefined;

  const localHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  let serverReadiness: "READY" | "NOT_READY" | "UNREACHABLE" = "UNREACHABLE";
  try {
    const res = await fetch(`http://${localHost}:${config.port}/readyz`, {
      signal: AbortSignal.timeout(1500),
    });
    const body = await res.json().catch(() => ({})) as { ready?: boolean; ok?: boolean };
    serverReadiness = res.ok && (body.ready === true || body.ok === true) ? "READY" : "NOT_READY";
  } catch {
    serverReadiness = "UNREACHABLE";
  }

  const requestedReviewedMode = flagValue(args, "--reviewed-mode");
  const reviewedTaskMode = requestedReviewedMode === "webui_supervised"
    ? "webui_supervised" as const
    : requestedReviewedMode === "direct_reviewer"
      ? "direct_reviewer" as const
      : undefined;
  const requestedMode = flagValue(args, "--mode") as
    | "isolated_review"
    | "persistent_session_thread"
    | "persistent_project_thread"
    | "pinned_conversation"
    | undefined;
  const requestedSettlement = flagValue(args, "--settlement-mode");
  const qualCtx = resolveQualificationContext({
    serverConfig: config,
    env,
    deploymentProfile: flagValue(args, "--profile"),
    defaultConversationMode: requestedMode,
    webuiProvider: flagValue(args, "--provider"),
    webuiSettlementMode: requestedSettlement === "reviewer_only"
      ? "reviewer_only"
      : requestedSettlement === "delivery_scoped_client"
        ? "delivery_scoped_client"
        : undefined,
    webuiReturnPathPrincipalId: flagValue(args, "--principal-id"),
    webuiConnectorIdentity: flagValue(args, "--connector-id"),
    reviewedTaskMode,
    workspaceSessionId: flagValue(args, "--workspace-session") ?? env.KONTROL_QUALIFY_WORKSPACE_SESSION_ID,
    targetAgentName: flagValue(args, "--agent") ?? env.KONTROL_QUALIFY_AGENT,
    handoffFrom: flagValue(args, "--from") ?? env.KONTROL_QUALIFY_HANDOFF_FROM,
    handoffTo: flagValue(args, "--to") ?? env.KONTROL_QUALIFY_HANDOFF_TO,
  });

  let live: LiveQualificationIdentity | undefined;
  let serverProjection: (OperationalQualificationStatus & {
    workspaceAppBuildId?: string;
    schemaContractOk?: boolean;
    runtimeConfigFingerprint?: string;
  }) | undefined;
  if (!hasExplicitIdentityOverride(args, env) && serverReadiness === "READY") {
    const budget = createQualificationRunBudget(resolveQualificationDeadlinePolicy(args));
    const { client } = await connectReviewerMcp(budget);
    try {
      const callBudgeted = createBudgetedMcpCaller(budget);
      try {
        const projected = await callBudgeted(client, "get_operational_qualification_status", {
          ...(flagValue(args, "--profile") ? { deploymentProfile: flagValue(args, "--profile") } : {}),
          ...(flagValue(args, "--workspace-session") ?? env.KONTROL_QUALIFY_WORKSPACE_SESSION_ID
            ? { workspaceId: flagValue(args, "--workspace-session") ?? env.KONTROL_QUALIFY_WORKSPACE_SESSION_ID }
            : {}),
          ...(flagValue(args, "--provider") ? { provider: flagValue(args, "--provider") } : {}),
          ...(requestedMode ? { conversationMode: requestedMode } : {}),
          ...(requestedSettlement === "reviewer_only" || requestedSettlement === "delivery_scoped_client"
            ? { settlementMode: requestedSettlement }
            : {}),
          ...(flagValue(args, "--principal-id") ? { returnPathPrincipalId: flagValue(args, "--principal-id") } : {}),
          ...(flagValue(args, "--connector-id") ? { connectorIdentity: flagValue(args, "--connector-id") } : {}),
          ...(reviewedTaskMode ? { reviewedTaskMode } : {}),
          ...(flagValue(args, "--agent") ?? env.KONTROL_QUALIFY_AGENT
            ? { targetAgentName: flagValue(args, "--agent") ?? env.KONTROL_QUALIFY_AGENT }
            : {}),
          ...(flagValue(args, "--from") ?? env.KONTROL_QUALIFY_HANDOFF_FROM
            ? { handoffFrom: flagValue(args, "--from") ?? env.KONTROL_QUALIFY_HANDOFF_FROM }
            : {}),
          ...(flagValue(args, "--to") ?? env.KONTROL_QUALIFY_HANDOFF_TO
            ? { handoffTo: flagValue(args, "--to") ?? env.KONTROL_QUALIFY_HANDOFF_TO }
            : {}),
        }, { phase: "admission" });
        if (typeof projected.buildId === "string" && typeof projected.toolSurfaceVersion === "string" && Array.isArray(projected.items)) {
          live = {
            buildId: projected.buildId,
            toolSurfaceVersion: projected.toolSurfaceVersion,
            workspaceAppBuildId: typeof projected.workspaceAppBuildId === "string" ? projected.workspaceAppBuildId : undefined,
            schemaContractOk: typeof projected.schemaContractOk === "boolean" ? projected.schemaContractOk : undefined,
          };
          serverProjection = {
            buildId: projected.buildId,
            toolSurfaceVersion: projected.toolSurfaceVersion,
            deploymentProfile: typeof projected.deploymentProfile === "string" ? projected.deploymentProfile : undefined,
            qualified: projected.qualified === true,
            items: projected.items as OperationalQualificationStatus["items"],
            ...(projected.reviewedTaskModes && typeof projected.reviewedTaskModes === "object"
              ? { reviewedTaskModes: projected.reviewedTaskModes as OperationalQualificationStatus["reviewedTaskModes"] }
              : {}),
            workspaceAppBuildId: live.workspaceAppBuildId,
            schemaContractOk: live.schemaContractOk,
            runtimeConfigFingerprint: typeof projected.runtimeConfigFingerprint === "string" ? projected.runtimeConfigFingerprint : undefined,
          };
        }
      } catch {
        // Older live builds do not yet expose get_operational_qualification_status;
        // fall back to authenticated identity + local DB evaluation.
      }
      if (!live) {
        const observed = await fetchLiveServerIdentity(
          client,
          budget,
          flagValue(args, "--workspace-session") ?? env.KONTROL_QUALIFY_WORKSPACE_SESSION_ID,
          flagValue(args, "--provider"),
          {
            conversationMode: requestedMode,
            settlementMode: requestedSettlement === "reviewer_only"
              ? "reviewer_only"
              : requestedSettlement === "delivery_scoped_client"
                ? "delivery_scoped_client"
                : undefined,
            returnPathPrincipalId: flagValue(args, "--principal-id"),
            connectorIdentity: flagValue(args, "--connector-id"),
          },
        );
        live = {
          buildId: observed.buildId,
          toolSurfaceVersion: observed.toolSurfaceVersion,
          workspaceAppBuildId: observed.workspaceAppBuildId,
        };
      }
    } finally {
      await client.close();
    }
  }

  const identity = resolveQualificationIdentity({ args, env, active, buildMeta, live });
  if (serverProjection) {
    return {
      buildId: serverProjection.buildId,
      toolSurfaceVersion: serverProjection.toolSurfaceVersion,
      ...(serverProjection.deploymentProfile ? { deploymentProfile: serverProjection.deploymentProfile } : {}),
      qualified: serverProjection.qualified,
      items: serverProjection.items,
      ...(serverProjection.reviewedTaskModes ? { reviewedTaskModes: serverProjection.reviewedTaskModes } : {}),
      serverReadiness,
      ...(active?.source ? { activeGenerationSource: active.source } : {}),
      assessmentMode: identity.assessmentMode,
      identitySource: identity.identitySource,
      identityDiagnostics: identity.diagnostics,
      projectionSource: "server_live_projection",
      ...(serverProjection.schemaContractOk !== undefined ? { schemaContractOk: serverProjection.schemaContractOk } : {}),
      ...(serverProjection.runtimeConfigFingerprint ? { runtimeConfigFingerprint: serverProjection.runtimeConfigFingerprint } : {}),
    };
  }
  const db = inspectDatabase(effectiveStateDir);
  try {
    const status = evaluateOperationalQualification({
      db,
      buildIdentity: { buildId: identity.buildId, workspaceAppBuildId: identity.workspaceAppBuildId },
      toolSurfaceVersion: identity.toolSurfaceVersion,
      ...qualCtx,
    });
    return {
      ...status,
      serverReadiness,
      ...(active?.source ? { activeGenerationSource: active.source } : {}),
      assessmentMode: identity.assessmentMode,
      identitySource: identity.identitySource,
      identityDiagnostics: identity.diagnostics,
      projectionSource: "local_db_fallback",
    };
  } finally {
    db.close();
  }
}
