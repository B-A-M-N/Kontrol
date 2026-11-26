/**
 * Live operational qualification status projection (`kontrol qualify status`).
 */
import { join } from "node:path";
import { loadConfig } from "../../config.js";
import { inspectDatabase } from "../../db/client.js";
import { resolveActiveGeneration } from "../../deployment/active-generation.js";
import { readMcpToolSurface } from "../../mcp/tool-names.js";
import {
  evaluateOperationalQualification,
  type OperationalQualificationStatus,
} from "../../qualification/operational-status.js";
import { resolveQualificationContext } from "../../qualification/qualification-context.js";
import { readBuildIdentity } from "../../runtime-identity.js";
import { flagValue } from "./context.js";

export async function runQualifyStatus(
  args: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Promise<OperationalQualificationStatus & {
  serverReadiness: "READY" | "NOT_READY" | "UNREACHABLE";
  activeGenerationSource?: string;
}> {
  const config = loadConfig(env);
  const active = resolveActiveGeneration({ stateDir: env.KONTROL_STATE_DIR?.trim() || undefined, env })
    ?? resolveActiveGeneration({ stateDir: config.stateDir, env });
  const effectiveStateDir = env.KONTROL_STATE_DIR?.trim() || active?.stateDir || config.stateDir;
  const buildMeta = active ? readBuildIdentity(join(active.artifactPath, "build-meta.json")) : undefined;
  const buildId = flagValue(args, "--build-id")
    ?? env.KONTROL_EXPECTED_BUILD_ID
    ?? active?.buildId
    ?? buildMeta?.buildId
    ?? env.KONTROL_CLI_RESOLVED_BUILD_ID
    ?? "unknown";
  const toolSurfaceVersion = flagValue(args, "--tool-surface")
    ?? env.KONTROL_EXPECTED_TOOL_SURFACE_VERSION
    ?? buildMeta?.toolSurfaceVersion
    ?? readMcpToolSurface().version;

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

  const db = inspectDatabase(effectiveStateDir);
  try {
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

    const status = evaluateOperationalQualification({
      db,
      buildIdentity: { buildId, workspaceAppBuildId: buildMeta?.workspaceAppBuildId },
      toolSurfaceVersion,
      ...qualCtx,
    });
    return {
      ...status,
      serverReadiness,
      ...(active?.source ? { activeGenerationSource: active.source } : {}),
    };
  } finally {
    db.close();
  }
}
