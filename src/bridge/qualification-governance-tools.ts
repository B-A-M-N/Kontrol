/**
 * Operational qualification projection & authenticated production acceptance
 * MCP tools (K-154-010, K-154-011).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import type { BridgeConfig } from "./context.js";
import { requireNonAutomatedReviewer } from "./context.js";
import { forbidden, isReviewer, livePrincipalId } from "./shared.js";
import { projectLiveOperationalQualification } from "../qualification/live-projection.js";
import { acceptProductionRelease } from "../qualification/production-acceptance.js";
import {
  evaluateQualificationWindow,
  readEffectiveHermesProviderConfigFingerprint,
  readQualificationWindowState,
  readVerifiedPreflightProviderFingerprint,
  verifyProductionAcceptanceForWindow,
} from "../deployment/qualification-window.js";

const CONVERSATION_MODE_ENUM = z.enum([
  "isolated_review",
  "persistent_session_thread",
  "persistent_project_thread",
  "pinned_conversation",
]);

export function registerQualificationGovernanceTools(
  server: McpServer,
  config: BridgeConfig,
  buildMetaPath: string,
): void {
  registerAppTool(
    server,
    "get_operational_qualification_status",
    {
      title: "Get live operational qualification status",
      description: "Return the server-side operational qualification projection bound to the running build identity, deployment profile, required contract, receipts, browser health, and qualification window state.",
      inputSchema: {
        deploymentProfile: z.string().optional(),
        workspaceId: z.string().optional(),
        provider: z.string().optional(),
        conversationMode: CONVERSATION_MODE_ENUM.optional(),
        settlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).optional(),
        returnPathPrincipalId: z.string().optional(),
        connectorIdentity: z.string().optional(),
        reviewedTaskMode: z.enum(["direct_reviewer", "webui_supervised"]).optional(),
        targetAgentName: z.string().optional(),
        handoffFrom: z.string().optional(),
        handoffTo: z.string().optional(),
      },
      outputSchema: {
        buildId: z.string(),
        serverVersion: z.string(),
        toolSurfaceVersion: z.string(),
        contentSha256: z.string().optional(),
        workspaceAppBuildId: z.string().optional(),
        deploymentProfile: z.string().optional(),
        schemaVersion: z.number(),
        schemaContractOk: z.boolean(),
        schemaContractDetail: z.string().optional(),
        launchGenerationId: z.string().optional(),
        runtimeConfigFingerprint: z.string(),
        qualified: z.boolean(),
        items: z.array(z.record(z.string(), z.unknown())),
        providerReadiness: z.record(z.string(), z.unknown()).optional(),
        reviewedTaskModes: z.record(z.string(), z.unknown()).optional(),
        webuiSubject: z.record(z.string(), z.unknown()),
        webuiSubjectFingerprint: z.string(),
        approvalSubjectFingerprint: z.string(),
        browserHealth: z.record(z.string(), z.unknown()).optional(),
        qualificationWindow: z.record(z.string(), z.unknown()).optional(),
        assessmentMode: z.literal("live_authenticated"),
        identitySource: z.literal("authenticated_mcp"),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "get_operational_qualification_status");
      if (!config.db) {
        return { content: [{ type: "text" as const, text: "Database unavailable for operational qualification projection." }], isError: true };
      }
      const stateDir = config.serverConfig?.stateDir;
      const windowState = stateDir ? readQualificationWindowState(stateDir) : { status: "none" as const };
      const providerConfigFingerprint = stateDir && windowState.status === "valid"
        ? readVerifiedPreflightProviderFingerprint(
            stateDir,
            windowState.record.candidateBuildId,
            windowState.record.candidateContentSha256,
          )
        : undefined;
      const effectiveProviderConfigFingerprint = readEffectiveHermesProviderConfigFingerprint();
      const projection = projectLiveOperationalQualification({
        db: config.db,
        serverConfig: config.serverConfig,
        buildMetaPath,
        providerConfigFingerprint,
        effectiveProviderConfigFingerprint,
        query: args,
      });
      const acceptanceVerified = stateDir && windowState.status === "valid"
        ? verifyProductionAcceptanceForWindow({
            stateDir,
            record: windowState.record,
            activeBuildId: projection.buildId,
            activeContentSha256: projection.contentSha256,
            runtimeConfigFingerprint: projection.runtimeConfigFingerprint,
            effectiveProviderConfigFingerprint,
          })
        : false;
      const windowEval = evaluateQualificationWindow({
        windowState,
        activeBuildId: projection.buildId,
        activeContentSha256: projection.contentSha256,
        operationalStatus: projection,
        acceptanceVerified,
      });
      const payload = {
        ...projection,
        items: projection.items as unknown as Array<Record<string, unknown>>,
        ...(projection.providerReadiness ? { providerReadiness: projection.providerReadiness as unknown as Record<string, unknown> } : {}),
        ...(projection.reviewedTaskModes ? { reviewedTaskModes: projection.reviewedTaskModes as unknown as Record<string, unknown> } : {}),
        qualificationWindow: {
          state: windowState.status,
          ...windowEval,
          ...(windowState.status === "valid" ? {
            deploymentId: windowState.record.deploymentId,
            candidateBuildId: windowState.record.candidateBuildId,
            expiresAt: windowState.record.expiresAt,
            status: windowState.record.status,
          } : {}),
        },
      };
      return {
        content: [{ type: "text" as const, text: `Operational qualification (${projection.buildId}): ${projection.qualified ? "QUALIFIED" : "INCOMPLETE"}` }],
        structuredContent: payload,
      };
    },
  );

  registerAppTool(
    server,
    "accept_production_release",
    {
      title: "Accept operationally qualified release for production",
      description: "Authenticated human operator acceptance gate. Revalidates exact runtime/artifact identity, schema contract, candidate-bound test and preflight evidence, all required operational qualification receipts, browser/provider identity, and qualification window state before signing production acceptance and transitioning the window.",
      inputSchema: {
        confirmationId: z.string().min(4).max(128).describe("Explicit operator confirmation ID."),
        deploymentId: z.string().optional(),
        deploymentProfile: z.string().optional(),
        workspaceId: z.string().optional(),
        provider: z.string().optional(),
        conversationMode: CONVERSATION_MODE_ENUM.optional(),
        settlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).optional(),
        returnPathPrincipalId: z.string().optional(),
        connectorIdentity: z.string().optional(),
      },
      outputSchema: {
        accepted: z.boolean(),
        executionId: z.string().optional(),
        windowTransitioned: z.boolean().optional(),
        acceptance: z.record(z.string(), z.unknown()).optional(),
        blockers: z.array(z.string()).optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async (args) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "accept_production_release");
      const automatedRejection = requireNonAutomatedReviewer(config, "accept_production_release");
      if (automatedRejection) return automatedRejection;
      const principalId = livePrincipalId(config);
      const stateDir = config.serverConfig?.stateDir;
      if (!config.db || !stateDir || !principalId) {
        return {
          content: [{ type: "text" as const, text: "Authenticated operator principal, database, and stateDir are required for production acceptance." }],
          isError: true,
        };
      }
      const result = acceptProductionRelease({
        db: config.db,
        stateDir,
        serverConfig: config.serverConfig,
        buildMetaPath,
        operatorPrincipalId: principalId,
        confirmationId: args.confirmationId,
        deploymentId: args.deploymentId,
        query: {
          deploymentProfile: args.deploymentProfile,
          workspaceId: args.workspaceId,
          provider: args.provider,
          conversationMode: args.conversationMode,
          settlementMode: args.settlementMode,
          returnPathPrincipalId: args.returnPathPrincipalId,
          connectorIdentity: args.connectorIdentity,
        },
      });
      if (!result.ok) {
        return {
          content: [{ type: "text" as const, text: `Production acceptance rejected: ${result.blockers.join("; ")}` }],
          structuredContent: { accepted: false, blockers: result.blockers },
          isError: true,
        };
      }
      return {
        content: [{ type: "text" as const, text: `Production release ${result.acceptance.candidateBuildId} accepted by ${principalId} (executionId=${result.executionId}).` }],
        structuredContent: {
          accepted: true,
          executionId: result.executionId,
          windowTransitioned: result.windowTransitioned,
          acceptance: result.acceptance as unknown as Record<string, unknown>,
        },
      };
    },
  );
}
