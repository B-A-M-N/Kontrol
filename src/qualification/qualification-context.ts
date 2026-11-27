/**
 * Single Canonical Qualification Context Resolver (K-148-001).
 *
 * Consumed by:
 *   - CLI (`src/cli/qualification/status.ts`)
 *   - MCP runtime identity (`src/bridge/qualification-tools.ts`)
 *   - Workspace App surface (`src/bridge/session-tools.ts`)
 *   - WebUI readiness controller (`src/server/webui-readiness-controller.ts`)
 *   - `evaluateOperationalQualification()` (`src/qualification/operational-status.ts`)
 *
 * Guarantees byte-identical effective policy, provider, settlement mode,
 * return-path principal, connector identity, browser profile, and required
 * capabilities across every entry point.
 */
import { loadConfig, resolveConfiguredWebUiReturnPath, type ServerConfig } from "../config.js";
import { loadKontrolFiles } from "../user-config.js";
import type { WebUiConversationMode } from "../webui-projects/types.js";
import type { ConfiguredAgentContract } from "./operational-status.js";
import type { ReviewedTaskExecutionMode } from "./runtime-qualification.js";
import type { QualificationKind } from "./runtime-receipts.js";

export type QualificationReviewerTarget =
  | {
      kind: "browser";
      browserProfileId?: string;
      provider: string;
    }
  | {
      kind: "external_invocation";
      enrollmentId: string;
      protocol?: string;
      subscriptionId?: string;
    };

export interface ResolveQualificationContextInput {
  serverConfig?: Partial<ServerConfig>;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  deploymentProfile?: string;
  requiredCapabilities?: readonly string[];
  requiredKinds?: readonly QualificationKind[];
  configuredAgents?: readonly ConfiguredAgentContract[];
  defaultConversationMode?: WebUiConversationMode;
  requireAgentMessageReceipt?: boolean;
  requirePersistentReviewLoop?: boolean;
  requireExternalReviewerRoundTrip?: boolean;
  configuredProfileId?: string;
  webuiProvider?: string;
  webuiSettlementMode?: "reviewer_only" | "delivery_scoped_client";
  webuiReturnPathPrincipalId?: string;
  webuiConnectorIdentity?: string;
  reviewerTarget?: QualificationReviewerTarget;
  enrollmentId?: string;
  reviewedTaskMode?: ReviewedTaskExecutionMode;
  workspaceSessionId?: string;
  targetAgentName?: string;
  handoffFrom?: string;
  handoffTo?: string;
}

export interface EffectiveQualificationContext {
  stateDir?: string;
  deploymentProfile?: string;
  requiredCapabilities?: readonly string[];
  requiredKinds?: readonly QualificationKind[];
  configuredAgents?: readonly ConfiguredAgentContract[];
  defaultConversationMode?: WebUiConversationMode;
  requireAgentMessageReceipt: boolean;
  requirePersistentReviewLoop: boolean;
  requireExternalReviewerRoundTrip: boolean;
  configuredProfileId?: string;
  webuiProvider: string;
  webuiSettlementMode?: "reviewer_only" | "delivery_scoped_client";
  webuiReturnPathPrincipalId?: string;
  webuiConnectorIdentity?: string;
  reviewerTarget?: QualificationReviewerTarget;
  enrollmentId?: string;
  reviewedTaskMode?: ReviewedTaskExecutionMode;
  workspaceSessionId?: string;
  targetAgentName?: string;
  handoffFrom?: string;
  handoffTo?: string;
}

/**
 * Hermetic normalization of explicit qualification inputs WITHOUT reading host
 * `~/.config/kontrol/` files (used inside pure `evaluateOperationalQualification`).
 */
export function normalizeQualificationContext(
  input: Omit<ResolveQualificationContextInput, "serverConfig" | "env"> = {},
): EffectiveQualificationContext {
  const webuiProvider = (input.webuiProvider ?? "chatgpt").trim().toLowerCase() || "chatgpt";
  const enrollmentId = input.enrollmentId?.trim()
    || (input.reviewerTarget?.kind === "external_invocation" ? input.reviewerTarget.enrollmentId.trim() : undefined);
  const reviewerTarget: QualificationReviewerTarget | undefined = input.reviewerTarget
    ?? (enrollmentId ? { kind: "external_invocation", enrollmentId } : undefined);
  return {
    ...(input.stateDir ? { stateDir: input.stateDir } : {}),
    ...(input.deploymentProfile ? { deploymentProfile: input.deploymentProfile } : {}),
    ...(input.requiredCapabilities ? { requiredCapabilities: input.requiredCapabilities } : {}),
    ...(input.requiredKinds ? { requiredKinds: input.requiredKinds } : {}),
    ...(input.configuredAgents ? { configuredAgents: input.configuredAgents } : {}),
    ...(input.defaultConversationMode ? { defaultConversationMode: input.defaultConversationMode } : {}),
    requireAgentMessageReceipt: Boolean(input.requireAgentMessageReceipt),
    requirePersistentReviewLoop: Boolean(input.requirePersistentReviewLoop),
    requireExternalReviewerRoundTrip: Boolean(input.requireExternalReviewerRoundTrip || reviewerTarget?.kind === "external_invocation"),
    ...(input.configuredProfileId ? { configuredProfileId: input.configuredProfileId } : {}),
    webuiProvider,
    ...(input.webuiSettlementMode ? { webuiSettlementMode: input.webuiSettlementMode } : {}),
    ...(input.webuiReturnPathPrincipalId ? { webuiReturnPathPrincipalId: input.webuiReturnPathPrincipalId } : {}),
    ...(input.webuiConnectorIdentity ? { webuiConnectorIdentity: input.webuiConnectorIdentity } : {}),
    ...(reviewerTarget ? { reviewerTarget } : {}),
    ...(enrollmentId ? { enrollmentId } : {}),
    ...(input.reviewedTaskMode ? { reviewedTaskMode: input.reviewedTaskMode } : {}),
    ...(input.workspaceSessionId ? { workspaceSessionId: input.workspaceSessionId } : {}),
    ...(input.targetAgentName ? { targetAgentName: input.targetAgentName } : {}),
    ...(input.handoffFrom ? { handoffFrom: input.handoffFrom } : {}),
    ...(input.handoffTo ? { handoffTo: input.handoffTo } : {}),
  };
}

export function resolveQualificationContext(
  input: ResolveQualificationContextInput = {},
): EffectiveQualificationContext {
  const env = input.env ?? process.env;
  let filesConfig: ReturnType<typeof loadKontrolFiles>["config"] | undefined;
  try {
    filesConfig = loadKontrolFiles(env).config;
  } catch {
    filesConfig = undefined;
  }
  const serverCfg = input.serverConfig ?? (() => {
    try {
      return loadConfig(env);
    } catch {
      return undefined;
    }
  })();

  const webuiProvider = (
    input.webuiProvider
    ?? env.KONTROL_WEBUI_PROVIDER
    ?? "chatgpt"
  ).trim().toLowerCase() || "chatgpt";

  const webuiSettlementMode: "reviewer_only" | "delivery_scoped_client" =
    input.webuiSettlementMode
    ?? (serverCfg?.webuiSettlementMode as "reviewer_only" | "delivery_scoped_client" | undefined)
    ?? (filesConfig?.webuiSettlementMode as "reviewer_only" | "delivery_scoped_client" | undefined)
    ?? "delivery_scoped_client";

  const configuredReturnPath = serverCfg
    ? resolveConfiguredWebUiReturnPath(serverCfg as ServerConfig, webuiProvider)
    : {};
  const perProviderFileCfg = filesConfig?.webuiReturnPaths?.[webuiProvider];

  const webuiReturnPathPrincipalId = input.webuiReturnPathPrincipalId?.trim()
    || (webuiSettlementMode === "delivery_scoped_client"
      ? (
        (
          configuredReturnPath.authenticatedPrincipalId
          ?? perProviderFileCfg?.authenticatedPrincipalId
          ?? filesConfig?.webuiReturnPathPrincipalId
          ?? env.KONTROL_WEBUI_RETURN_PATH_PRINCIPAL_ID?.trim()
        ) || undefined
      )
      : undefined);

  const webuiConnectorIdentity = input.webuiConnectorIdentity?.trim()
    || (webuiSettlementMode === "delivery_scoped_client"
      ? (
        (
          configuredReturnPath.connectorIdentity
          ?? perProviderFileCfg?.connectorIdentity
          ?? filesConfig?.webuiConnectorIdentity
          ?? env.KONTROL_WEBUI_CONNECTOR_IDENTITY?.trim()
        ) || undefined
      )
      : undefined);

  const deploymentProfile = input.deploymentProfile
    ?? env.KONTROL_DEPLOYMENT_PROFILE?.trim()
    ?? serverCfg?.deploymentProfile
    ?? undefined;

  const requiredCapabilities = input.requiredCapabilities ?? serverCfg?.requiredCapabilities;
  const configuredProfileId = input.configuredProfileId ?? serverCfg?.webuiBrowserProfileId;
  const defaultConversationMode = input.defaultConversationMode;
  const requirePersistentReviewLoop = Boolean(
    input.requirePersistentReviewLoop
    || env.KONTROL_REQUIRE_PERSISTENT_REVIEW_LOOP === "1"
    || defaultConversationMode === "persistent_session_thread"
    || defaultConversationMode === "persistent_project_thread",
  );
  const requireAgentMessageReceipt = Boolean(
    input.requireAgentMessageReceipt
    || env.KONTROL_REQUIRE_AGENT_MESSAGE_RECEIPT === "1",
  );

  const effectiveEnrollmentId = input.enrollmentId?.trim()
    || (input.reviewerTarget?.kind === "external_invocation" ? input.reviewerTarget.enrollmentId.trim() : undefined);
  const effectiveReviewerTarget: QualificationReviewerTarget | undefined = input.reviewerTarget
    ?? (effectiveEnrollmentId ? { kind: "external_invocation", enrollmentId: effectiveEnrollmentId } : undefined);
  const requireExternalReviewerRoundTrip = Boolean(
    input.requireExternalReviewerRoundTrip
    || env.KONTROL_REQUIRE_EXTERNAL_REVIEWER_ROUND_TRIP === "1"
    || effectiveReviewerTarget?.kind === "external_invocation",
  );
  const stateDir = input.stateDir ?? serverCfg?.stateDir;

  return {
    ...(stateDir ? { stateDir } : {}),
    ...(deploymentProfile ? { deploymentProfile } : {}),
    ...(requiredCapabilities ? { requiredCapabilities } : {}),
    ...(input.requiredKinds ? { requiredKinds: input.requiredKinds } : {}),
    ...(input.configuredAgents ? { configuredAgents: input.configuredAgents } : {}),
    ...(defaultConversationMode ? { defaultConversationMode } : {}),
    requireAgentMessageReceipt,
    requirePersistentReviewLoop,
    requireExternalReviewerRoundTrip,
    ...(configuredProfileId ? { configuredProfileId } : {}),
    webuiProvider,
    webuiSettlementMode,
    ...(webuiReturnPathPrincipalId ? { webuiReturnPathPrincipalId } : {}),
    ...(webuiConnectorIdentity ? { webuiConnectorIdentity } : {}),
    ...(effectiveReviewerTarget ? { reviewerTarget: effectiveReviewerTarget } : {}),
    ...(effectiveEnrollmentId ? { enrollmentId: effectiveEnrollmentId } : {}),
    ...(input.reviewedTaskMode ? { reviewedTaskMode: input.reviewedTaskMode } : {}),
    ...(input.workspaceSessionId ? { workspaceSessionId: input.workspaceSessionId } : {}),
    ...(input.targetAgentName ? { targetAgentName: input.targetAgentName } : {}),
    ...(input.handoffFrom ? { handoffFrom: input.handoffFrom } : {}),
    ...(input.handoffTo ? { handoffTo: input.handoffTo } : {}),
  };
}
