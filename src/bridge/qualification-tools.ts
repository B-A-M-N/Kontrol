/**
 * Thin MCP tool registration facade for operational qualification tools (R-002).
 *
 * Delegates all durable fixture registration, idempotent admission, state
 * projection, settlement provenance verification, cancellation, and immutable
 * finalization to `src/qualification/protocol/*`.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod/v4";
import type { BridgeConfig } from "./context.js";
import { forbidden, isReviewer, livePrincipalId } from "./shared.js";
import { readMcpServerVersion } from "../mcp/tool-logging.js";
import { readQualificationWindowState } from "../deployment/qualification-window.js";
import {
  deriveApprovalSubjectFingerprint,
  deriveWebUiSubjectFingerprint,
  normalizeWebUiSubjectMaterial,
  type WebUiSubjectMaterial,
} from "../qualification/runtime-qualification.js";
import { resolveQualificationContext } from "../qualification/qualification-context.js";
import { resolveWebUiSubjectMaterialForContext } from "../qualification/subject-resolver.js";
import type { WebUiConversationMode } from "../webui-projects/types.js";
import { createProtocolQualificationLifecycle } from "../qualification/protocol/lifecycle.js";
import { projectRedactedBrowserHealth } from "../review-browser/browser-health-projector.js";
import { registerQualificationGovernanceTools } from "./qualification-governance-tools.js";

export type {
  WebUiQualificationProtocol,
  WebUiQualificationRun,
  WebUiQualificationState,
} from "../qualification/protocol/types.js";

const PROTOCOL_ENUM = z.enum([
  "kontrol.webui-agent-message.v1",
  "kontrol.review-browser-prompt.v1",
  "kontrol.webui-supervisor-decision.v1",
  "kontrol.human-approval-notice.v1",
]);

const CONVERSATION_MODE_ENUM = z.enum([
  "isolated_review",
  "persistent_session_thread",
  "persistent_project_thread",
  "pinned_conversation",
]);

const QUALIFICATION_RUN_OUTPUT_SCHEMA = {
  qualificationId: z.string(),
  buildId: z.string(),
  admissionBuildId: z.string(),
  admissionToolSurfaceVersion: z.string(),
  admissionSubjectFingerprint: z.string(),
  admissionPhase: z.enum(["reserved", "fixture_created", "route_materialized", "message_created", "dispatch_enqueued", "active"]).optional(),
  protocol: z.string(),
  provider: z.string(),
  workSessionId: z.string(),
  routeId: z.string(),
  routeEpoch: z.number(),
  reviewThreadId: z.string(),
  messageId: z.string(),
  deliveryId: z.string().optional(),
  state: z.enum([
    "queued",
    "delivery_pending",
    "awaiting_settlement",
    "blocked",
    "uncertain",
    "passed",
    "failed",
    "cancelled",
  ]),
  executionStatus: z.enum(["pending", "passed", "failed", "cancelled"]),
  fixtureLifecycle: z.enum(["active", "cleanup_pending", "cleaned"]),
  cleanupErrors: z.array(z.string()).optional(),
  blockedReason: z.string().optional(),
  settlementCommitId: z.string().optional(),
  settlementMode: z.string().optional(),
  conversationMode: z.string().optional(),
  authenticatedSettlementPrincipalId: z.string().optional(),
  authenticatedConnectorIdentity: z.string().optional(),
  webuiProjectBindingId: z.string().optional(),
  webuiProjectBindingRevision: z.number().optional(),
  settled: z.boolean(),
  detail: z.string(),
};

export function registerQualificationTools(server: McpServer, config: BridgeConfig): void {
  const buildMetaPath = join(dirname(fileURLToPath(import.meta.url)), "..", "build-meta.json");
  const lifecycle = createProtocolQualificationLifecycle(config, buildMetaPath);

  registerAppTool(
    server,
    "get_runtime_qualification_identity",
    {
      title: "Get runtime qualification identity",
      description: "Return the running Kontrol server's authoritative buildId, serverVersion, toolSurfaceVersion, workspaceAppBuildId, live applied schemaVersion + schemaContractOk, and complete workspace-scoped WebUI/approval qualification subjects.",
      inputSchema: {
        workspaceId: z.string().optional(),
        provider: z.string().optional(),
        conversationMode: CONVERSATION_MODE_ENUM.optional(),
        settlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).optional(),
        returnPathPrincipalId: z.string().optional(),
        connectorIdentity: z.string().optional(),
      },
      outputSchema: {
        buildId: z.string(),
        serverVersion: z.string(),
        toolSurfaceVersion: z.string(),
        workspaceAppBuildId: z.string().optional(),
        candidateContentSha256: z.string().optional(),
        activeQualificationDeploymentId: z.string().optional(),
        authenticatedPrincipalId: z.string().optional(),
        schemaVersion: z.number(),
        schemaContractOk: z.boolean(),
        schemaContractDetail: z.string().optional(),
        launchGenerationId: z.string().optional(),
        webuiSubject: z.record(z.string(), z.unknown()),
        webuiSubjectFingerprint: z.string(),
        approvalSubjectFingerprint: z.string(),
        browserHealth: z.record(z.string(), z.unknown()).optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, provider, conversationMode, settlementMode, returnPathPrincipalId, connectorIdentity }: {
      workspaceId?: string;
      provider?: string;
      conversationMode?: WebUiConversationMode;
      settlementMode?: "reviewer_only" | "delivery_scoped_client";
      returnPathPrincipalId?: string;
      connectorIdentity?: string;
    }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "get_runtime_qualification_identity");
      const { buildId, workspaceAppBuildId, candidateContentSha256, toolSurfaceVersion } = lifecycle.readLiveIdentity();
      const serverVersion = readMcpServerVersion();
      const schemaStatus = lifecycle.readLiveSchemaStatus(buildId);
      const effectiveStateDir = config.serverConfig?.stateDir;
      const winState = effectiveStateDir ? readQualificationWindowState(effectiveStateDir) : undefined;
      const activeQualificationDeploymentId =
        winState?.status === "valid" && winState.record.status === "active"
          ? winState.record.deploymentId
          : undefined;
      const qualCtx = resolveQualificationContext({
        serverConfig: config.serverConfig,
        webuiProvider: provider,
        defaultConversationMode: conversationMode,
        webuiSettlementMode: settlementMode,
        webuiReturnPathPrincipalId: returnPathPrincipalId,
        webuiConnectorIdentity: connectorIdentity,
        workspaceSessionId: workspaceId,
      });
      const webuiSubject: WebUiSubjectMaterial = config.db
        ? resolveWebUiSubjectMaterialForContext({
            db: config.db,
            buildId,
            toolSurfaceVersion,
            context: qualCtx,
            candidateConversationMode: conversationMode,
            stateDir: qualCtx.stateDir ?? config.serverConfig?.stateDir,
          })
        : {
            buildId,
            toolSurfaceVersion,
            provider: qualCtx.webuiProvider,
            ...(conversationMode ? { conversationMode } : {}),
            settlementMode: qualCtx.webuiSettlementMode,
            ...(qualCtx.webuiReturnPathPrincipalId ? { returnPathPrincipalId: qualCtx.webuiReturnPathPrincipalId } : {}),
            ...(qualCtx.webuiConnectorIdentity ? { connectorIdentity: qualCtx.webuiConnectorIdentity } : {}),
          };
      const normalizedSubject = normalizeWebUiSubjectMaterial(webuiSubject);
      const browserHealth = config.db
        ? projectRedactedBrowserHealth(config.db, {
            provider: qualCtx.webuiProvider,
            configuredProfileId: qualCtx.configuredProfileId,
          })
        : undefined;
      const authenticatedPrincipalId = livePrincipalId(config) ?? config.principalId;
      const payload = {
        buildId,
        serverVersion,
        toolSurfaceVersion,
        ...(workspaceAppBuildId ? { workspaceAppBuildId } : {}),
        ...(candidateContentSha256 ? { candidateContentSha256 } : {}),
        ...(activeQualificationDeploymentId ? { activeQualificationDeploymentId } : {}),
        ...(authenticatedPrincipalId ? { authenticatedPrincipalId } : {}),
        schemaVersion: schemaStatus.schemaVersion,
        schemaContractOk: schemaStatus.schemaContractOk,
        ...(schemaStatus.schemaContractDetail ? { schemaContractDetail: schemaStatus.schemaContractDetail } : {}),
        ...(config.serverConfig?.launchGenerationId ? { launchGenerationId: config.serverConfig.launchGenerationId } : {}),
        webuiSubject: normalizedSubject as Record<string, unknown>,
        webuiSubjectFingerprint: deriveWebUiSubjectFingerprint(webuiSubject),
        approvalSubjectFingerprint: deriveApprovalSubjectFingerprint({
          buildId,
          toolSurfaceVersion,
          workspaceAppBuildId,
          browserAuthRevision: webuiSubject.browserAuthRevision,
        }),
        ...(browserHealth ? { browserHealth: browserHealth as unknown as Record<string, unknown> } : {}),
      };
      return {
        content: [{ type: "text" as const, text: `Runtime qualification identity: build=${buildId} surface=${toolSurfaceVersion} schema=${schemaStatus.schemaVersion} (contractOk=${schemaStatus.schemaContractOk})` }],
        structuredContent: payload,
      };
    },
  );

  registerQualificationGovernanceTools(server, config, buildMetaPath);

  registerAppTool(
    server,
    "start_webui_qualification",
    {
      title: "Start durable WebUI qualification run",
      description: "Idempotently admit one durable, resumable WebUI protocol qualification fixture bound to the current build/subject identity and return its durable IDs immediately.",
      inputSchema: {
        workspaceId: z.string().min(1),
        protocol: PROTOCOL_ENUM,
        clientMutationId: z.string().min(1).max(128).optional().describe("Stable idempotency key preventing duplicate admission on lost responses."),
        profileId: z.string().optional(),
        provider: z.string().optional(),
        conversationMode: CONVERSATION_MODE_ENUM.optional(),
        settlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).optional(),
        returnPathPrincipalId: z.string().optional(),
        connectorIdentity: z.string().optional(),
        projectBindingId: z.string().optional(),
        projectBindingRevision: z.number().int().positive().optional(),
      },
      outputSchema: QUALIFICATION_RUN_OUTPUT_SCHEMA,
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async (args) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "start_webui_qualification");
      const admitted = await lifecycle.admitRun(args);
      if (!admitted.ok) return { content: [{ type: "text" as const, text: admitted.error }], isError: true };
      return {
        content: [{ type: "text" as const, text: `Admitted durable WebUI qualification ${admitted.run.qualificationId} (${admitted.run.protocol}) route=${admitted.run.routeId} state=${admitted.run.state}.` }],
        structuredContent: { ...admitted.run, settled: admitted.run.state === "passed" },
      };
    },
  );

  registerAppTool(
    server,
    "inspect_webui_qualification",
    {
      title: "Inspect durable WebUI qualification run",
      description: "Inspect a registered WebUI qualification fixture without mutating or cancelling it; rejects ordinary non-fixture work sessions.",
      inputSchema: {
        qualificationId: z.string().min(1),
        protocol: PROTOCOL_ENUM.optional(),
        returnPathPrincipalId: z.string().optional(),
        connectorIdentity: z.string().optional(),
      },
      outputSchema: QUALIFICATION_RUN_OUTPUT_SCHEMA,
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ qualificationId, protocol, returnPathPrincipalId, connectorIdentity }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "inspect_webui_qualification");
      const inspected = lifecycle.inspectRunAuthorized(qualificationId, { protocol, returnPathPrincipalId, connectorIdentity });
      if (!inspected.ok) return { content: [{ type: "text" as const, text: inspected.error }], isError: true };
      const run = inspected.run;
      return {
        content: [{ type: "text" as const, text: run.detail }],
        structuredContent: { ...run, settled: run.state === "passed" },
      };
    },
  );

  registerAppTool(
    server,
    "await_webui_qualification",
    {
      title: "Await durable WebUI qualification progress",
      description: "Observe a registered WebUI qualification fixture for a bounded wait window (default 20s, max 45s) without cancelling on timeout.",
      inputSchema: {
        qualificationId: z.string().min(1),
        protocol: PROTOCOL_ENUM.optional(),
        returnPathPrincipalId: z.string().optional(),
        connectorIdentity: z.string().optional(),
        waitMs: z.number().int().min(500).max(45_000).optional().default(20_000),
      },
      outputSchema: QUALIFICATION_RUN_OUTPUT_SCHEMA,
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ qualificationId, protocol, returnPathPrincipalId, connectorIdentity, waitMs = 20_000 }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "await_webui_qualification");
      const run = await lifecycle.awaitRun(qualificationId, waitMs, { protocol, returnPathPrincipalId, connectorIdentity });
      if (!run) return { content: [{ type: "text" as const, text: `Unknown or non-fixture WebUI qualification run: ${qualificationId}.` }], isError: true };
      return {
        content: [{ type: "text" as const, text: run.detail }],
        structuredContent: { ...run, settled: run.state === "passed" },
      };
    },
  );

  registerAppTool(
    server,
    "cancel_webui_qualification",
    {
      title: "Cancel durable WebUI qualification run",
      description: "Explicitly cancel a registered WebUI qualification fixture; refuses ordinary production work sessions.",
      inputSchema: { qualificationId: z.string().min(1) },
      outputSchema: QUALIFICATION_RUN_OUTPUT_SCHEMA,
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ qualificationId }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "cancel_webui_qualification");
      const cancelled = lifecycle.cancelRun(qualificationId);
      if (!cancelled.ok) return { content: [{ type: "text" as const, text: cancelled.error }], isError: true };
      return {
        content: [{ type: "text" as const, text: cancelled.run.detail }],
        structuredContent: { ...cancelled.run, settled: cancelled.run.state === "passed" },
      };
    },
  );

  registerAppTool(
    server,
    "finalize_webui_qualification",
    {
      title: "Finalize durable WebUI qualification run",
      description: "Verify admission-build & settlement provenance, persist immutable passed outcome, and clean up the registered fixture; idempotent on repeat calls.",
      inputSchema: {
        qualificationId: z.string().min(1),
        protocol: PROTOCOL_ENUM.optional(),
        returnPathPrincipalId: z.string().optional(),
        connectorIdentity: z.string().optional(),
      },
      outputSchema: QUALIFICATION_RUN_OUTPUT_SCHEMA,
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ qualificationId, protocol, returnPathPrincipalId, connectorIdentity }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "finalize_webui_qualification");
      const finalized = lifecycle.finalizeRun(qualificationId, { protocol, returnPathPrincipalId, connectorIdentity });
      if (!finalized.ok) {
        return {
          content: [{ type: "text" as const, text: finalized.error }],
          isError: true,
          ...(finalized.run ? { structuredContent: { ...finalized.run, settled: false } } : {}),
        };
      }
      return {
        content: [{ type: "text" as const, text: finalized.run.detail }],
        structuredContent: { ...finalized.run, settled: true },
      };
    },
  );

  registerAppTool(
    server,
    "qualify_webui_turn_protocol",
    {
      title: "Qualify WebUI turn protocol",
      description: "Backward-compatible wrapper around durable WebUI protocol qualification; preserves immutable passed outcome independently of fixture cleanup.",
      inputSchema: {
        workspaceId: z.string().min(1),
        protocol: PROTOCOL_ENUM,
        clientMutationId: z.string().min(1).max(128).optional(),
        profileId: z.string().optional(),
        provider: z.string().optional(),
        conversationMode: CONVERSATION_MODE_ENUM.optional(),
        settlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).optional(),
        returnPathPrincipalId: z.string().optional(),
        connectorIdentity: z.string().optional(),
        projectBindingId: z.string().optional(),
        projectBindingRevision: z.number().int().positive().optional(),
        timeoutMs: z.number().int().min(1_000).max(300_000).optional().default(120_000),
        autoCleanup: z.boolean().optional().default(true),
      },
      outputSchema: {
        protocol: z.string(),
        deliveryId: z.string().optional(),
        workSessionId: z.string(),
        routeId: z.string().optional(),
        routeEpoch: z.number().optional(),
        threadId: z.string().optional(),
        messageId: z.string().optional(),
        provider: z.string().optional(),
        settlementMode: z.string().optional(),
        conversationMode: z.string().optional(),
        authenticatedSettlementPrincipalId: z.string().optional(),
        authenticatedConnectorIdentity: z.string().optional(),
        settlementOutcomeId: z.string().optional(),
        webuiProjectBindingId: z.string().optional(),
        webuiProjectBindingRevision: z.number().optional(),
        state: z.string().optional(),
        blockedReason: z.string().optional(),
        settled: z.boolean(),
        detail: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async (args) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "qualify_webui_turn_protocol");
      const admitted = await lifecycle.admitRun(args);
      if (!admitted.ok) return { content: [{ type: "text" as const, text: admitted.error }], isError: true };
      const { qualificationId } = admitted.run;
      const deadline = Date.now() + (args.timeoutMs ?? 120_000);
      let current = admitted.run;
      while (Date.now() < deadline) {
        const remaining = Math.max(500, deadline - Date.now());
        const next = await lifecycle.awaitRun(qualificationId, Math.min(remaining, 10_000), {
          protocol: args.protocol,
          returnPathPrincipalId: args.returnPathPrincipalId,
          connectorIdentity: args.connectorIdentity,
        });
        if (!next) break;
        current = next;
        if (["passed", "blocked", "uncertain", "failed", "cancelled"].includes(current.state)) break;
      }
      const settled = current.state === "passed";
      if (settled && args.autoCleanup !== false) {
        const finalized = lifecycle.finalizeRun(qualificationId, {
          protocol: args.protocol,
          returnPathPrincipalId: args.returnPathPrincipalId,
          connectorIdentity: args.connectorIdentity,
        });
        if (finalized.ok) current = finalized.run;
      } else if (!settled && args.autoCleanup !== false) {
        lifecycle.cleanupRegisteredFixture(qualificationId, Boolean(current.routeId));
      }
      return {
        content: [{ type: "text" as const, text: current.detail }],
        isError: !settled,
        structuredContent: {
          protocol: current.protocol,
          ...(current.deliveryId ? { deliveryId: current.deliveryId } : {}),
          workSessionId: current.workSessionId,
          routeId: current.routeId,
          routeEpoch: current.routeEpoch,
          threadId: current.reviewThreadId,
          messageId: current.messageId,
          provider: current.provider,
          settlementMode: current.settlementMode,
          conversationMode: current.conversationMode,
          ...(current.authenticatedSettlementPrincipalId ? { authenticatedSettlementPrincipalId: current.authenticatedSettlementPrincipalId } : {}),
          ...(current.authenticatedConnectorIdentity ? { authenticatedConnectorIdentity: current.authenticatedConnectorIdentity } : {}),
          ...(current.settlementCommitId ? { settlementOutcomeId: current.settlementCommitId } : {}),
          ...(current.webuiProjectBindingId ? { webuiProjectBindingId: current.webuiProjectBindingId } : {}),
          ...(current.webuiProjectBindingRevision !== undefined ? { webuiProjectBindingRevision: current.webuiProjectBindingRevision } : {}),
          state: current.state,
          ...(current.blockedReason ? { blockedReason: current.blockedReason } : {}),
          settled,
          detail: current.detail,
        },
      };
    },
  );
}
