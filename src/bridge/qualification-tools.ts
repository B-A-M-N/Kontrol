/**
 * Server-owned operational qualification tools:
 *   - `get_runtime_qualification_identity`: authoritative running buildId,
 *     serverVersion, toolSurfaceVersion, workspaceAppBuildId, live applied
 *     schemaVersion + schemaContractOk, and workspace-scoped WebUI/approval
 *     qualification subjects.
 *   - `qualify_webui_turn_protocol`: exercises one of the three WebUI turn
 *     protocols through the server's existing durable ReviewerJobStore /
 *     DispatchOutbox / ReviewerBrowserController broker (never a second broker)
 *     using real production primitives (ensureAutomatedTransportBinding,
 *     validateRouteProjectBinding, reviewWorkflow.submitForReview,
 *     modelDecisions.createOrGet), cleans up disposable fixture state in
 *     `finally`, and returns `settled: true` only after authenticated settlement.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod/v4";
import type { BridgeConfig } from "./context.js";
import { forbidden, isReviewer } from "./shared.js";
import { readBuildIdentity } from "../runtime-identity.js";
import { inspectDatabaseSchemaContract, LATEST_SCHEMA_VERSION } from "../db/migrations.js";
import { readMcpServerVersion } from "../mcp/tool-logging.js";
import { readMcpToolSurface } from "../mcp/tool-names.js";
import {
  deriveApprovalSubjectFingerprint,
  deriveWebUiSubjectFingerprint,
  readCurrentWebUiSubjectMaterial,
  type WebUiSubjectMaterial,
} from "../qualification/runtime-qualification.js";
import { mcpOwnerContextId } from "../mcp/owner-context.js";
import { validateRouteProjectBinding } from "../webui-projects/validation.js";
import { resolveReviewContextForWorkspace } from "../webui-projects/resolver.js";
import { resolveConfiguredWebUiReturnPath } from "../config.js";
import { findLatestDeliverySettlementCommitForSession } from "../review-browser/settlement-provenance.js";

export function registerQualificationTools(server: McpServer, config: BridgeConfig): void {
  const buildMetaPath = join(dirname(fileURLToPath(import.meta.url)), "..", "build-meta.json");

  function readLiveSchemaStatus(buildId: string): { schemaVersion: number; schemaContractOk: boolean; schemaContractDetail?: string } {
    if (!config.db) {
      return { schemaVersion: LATEST_SCHEMA_VERSION, schemaContractOk: false, schemaContractDetail: "database unavailable" };
    }
    const contract = inspectDatabaseSchemaContract(config.db.sqlite, { deployedBuildId: buildId });
    return {
      schemaVersion: contract.appliedVersion ?? 0,
      schemaContractOk: contract.ok,
      ...(!contract.ok ? {
        schemaContractDetail: `applied=${contract.appliedVersion} expected=${contract.expectedVersion} missing=${contract.missing.length}`,
      } : {}),
    };
  }

  registerAppTool(
    server,
    "get_runtime_qualification_identity",
    {
      title: "Get runtime qualification identity",
      description: "Return the running Kontrol server's authoritative buildId, serverVersion, toolSurfaceVersion, workspaceAppBuildId, live applied schemaVersion + schemaContractOk, and workspace-scoped WebUI/approval qualification subjects.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Optional workspace session ID to scope the WebUI Project binding subject."),
        provider: z.string().optional().describe("Optional WebUI provider ID (e.g. 'chatgpt', 'gemini') to scope the WebUI qualification subject."),
        settlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).optional().describe("Optional return-path settlement mode to bind into the WebUI qualification subject."),
        returnPathPrincipalId: z.string().optional().describe("Optional authenticated client principal ID for delivery_scoped_client qualification."),
        connectorIdentity: z.string().optional().describe("Optional connector identity for delivery_scoped_client qualification."),
      },
      outputSchema: {
        buildId: z.string(),
        serverVersion: z.string(),
        toolSurfaceVersion: z.string(),
        workspaceAppBuildId: z.string().optional(),
        schemaVersion: z.number(),
        schemaContractOk: z.boolean(),
        schemaContractDetail: z.string().optional(),
        launchGenerationId: z.string().optional(),
        webuiSubject: z.record(z.string(), z.unknown()),
        webuiSubjectFingerprint: z.string(),
        approvalSubjectFingerprint: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({
      workspaceId,
      provider,
      settlementMode,
      returnPathPrincipalId,
      connectorIdentity,
    }: {
      workspaceId?: string;
      provider?: string;
      settlementMode?: "reviewer_only" | "delivery_scoped_client";
      returnPathPrincipalId?: string;
      connectorIdentity?: string;
    }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "get_runtime_qualification_identity");
      const buildMeta = readBuildIdentity(buildMetaPath);
      const buildId = buildMeta.buildId ?? process.env.KONTROL_BUILD_ID ?? "unknown";
      const serverVersion = readMcpServerVersion();
      const toolSurfaceVersion = readMcpToolSurface().version;
      const workspaceAppBuildId = buildMeta.workspaceAppBuildId;
      const schemaStatus = readLiveSchemaStatus(buildId);
      const normalizedProvider = provider?.trim().toLowerCase() || undefined;
      const effectiveSettlementMode = settlementMode ?? config.serverConfig?.webuiSettlementMode;
      const effectivePrincipalId = returnPathPrincipalId?.trim()
        || (effectiveSettlementMode === "delivery_scoped_client" ? config.serverConfig?.webuiReturnPathPrincipalId : undefined);
      const effectiveConnectorId = connectorIdentity?.trim()
        || (effectiveSettlementMode === "delivery_scoped_client" ? config.serverConfig?.webuiConnectorIdentity : undefined);
      const webuiSubject: WebUiSubjectMaterial = config.db
        ? readCurrentWebUiSubjectMaterial(config.db.sqlite, {
            buildId,
            toolSurfaceVersion,
            ...(normalizedProvider ? { provider: normalizedProvider } : {}),
            ...(effectiveSettlementMode ? { settlementMode: effectiveSettlementMode } : {}),
            ...(effectivePrincipalId ? { returnPathPrincipalId: effectivePrincipalId } : {}),
            ...(effectiveConnectorId ? { connectorIdentity: effectiveConnectorId } : {}),
            configuredProfileId: config.serverConfig?.webuiBrowserProfileId,
            workspaceSessionId: workspaceId,
          })
        : {
            buildId,
            toolSurfaceVersion,
            ...(normalizedProvider ? { provider: normalizedProvider } : {}),
            ...(effectiveSettlementMode ? { settlementMode: effectiveSettlementMode } : {}),
            ...(effectivePrincipalId ? { returnPathPrincipalId: effectivePrincipalId } : {}),
            ...(effectiveConnectorId ? { connectorIdentity: effectiveConnectorId } : {}),
          };
      const webuiSubjectFingerprint = deriveWebUiSubjectFingerprint(webuiSubject);
      const approvalSubjectFingerprint = deriveApprovalSubjectFingerprint({
        buildId,
        toolSurfaceVersion,
        workspaceAppBuildId,
        browserAuthRevision: webuiSubject.browserAuthRevision,
      });
      const payload = {
        buildId,
        serverVersion,
        toolSurfaceVersion,
        ...(workspaceAppBuildId ? { workspaceAppBuildId } : {}),
        schemaVersion: schemaStatus.schemaVersion,
        schemaContractOk: schemaStatus.schemaContractOk,
        ...(schemaStatus.schemaContractDetail ? { schemaContractDetail: schemaStatus.schemaContractDetail } : {}),
        ...(config.serverConfig?.launchGenerationId ? { launchGenerationId: config.serverConfig.launchGenerationId } : {}),
        webuiSubject: webuiSubject as unknown as Record<string, unknown>,
        webuiSubjectFingerprint,
        approvalSubjectFingerprint,
      };
      return {
        content: [{
          type: "text" as const,
          text: `Runtime qualification identity: build=${buildId} surface=${toolSurfaceVersion} schema=${schemaStatus.schemaVersion} (contractOk=${schemaStatus.schemaContractOk})`,
        }],
        structuredContent: payload,
      };
    },
  );

  registerAppTool(
    server,
    "qualify_webui_turn_protocol",
    {
      title: "Qualify WebUI turn protocol",
      description: "Enqueue and settle one live WebUI turn protocol (agent message, review prompt, supervisor decision, or human approval notice) through the existing durable ReviewerJobStore / DispatchOutbox / ReviewerBrowserController broker.",
      inputSchema: {
        workspaceId: z.string().min(1),
        protocol: z.enum([
          "kontrol.webui-agent-message.v1",
          "kontrol.review-browser-prompt.v1",
          "kontrol.webui-supervisor-decision.v1",
          "kontrol.human-approval-notice.v1",
        ]),
        profileId: z.string().optional(),
        provider: z.string().optional(),
        conversationMode: z.enum(["isolated_review", "persistent_session_thread", "persistent_project_thread", "pinned_conversation"]).optional(),
        settlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).optional(),
        returnPathPrincipalId: z.string().optional(),
        connectorIdentity: z.string().optional(),
        projectBindingId: z.string().optional(),
        projectBindingRevision: z.number().int().positive().optional(),
        timeoutMs: z.number().int().min(1_000).max(300_000).optional().default(120_000),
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
        settled: z.boolean(),
        detail: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({
      workspaceId,
      protocol,
      profileId,
      provider,
      conversationMode,
      settlementMode,
      returnPathPrincipalId,
      connectorIdentity,
      projectBindingId,
      projectBindingRevision,
      timeoutMs = 120_000,
    }: {
      workspaceId: string;
      protocol:
        | "kontrol.webui-agent-message.v1"
        | "kontrol.review-browser-prompt.v1"
        | "kontrol.webui-supervisor-decision.v1"
        | "kontrol.human-approval-notice.v1";
      profileId?: string;
      provider?: string;
      conversationMode?: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation";
      settlementMode?: "reviewer_only" | "delivery_scoped_client";
      returnPathPrincipalId?: string;
      connectorIdentity?: string;
      projectBindingId?: string;
      projectBindingRevision?: number;
      timeoutMs?: number;
    }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "qualify_webui_turn_protocol");
      if (!config.db || !config.reviewRoutes || !config.reviewThreads || !config.dispatchOutbox) {
        return {
          content: [{ type: "text" as const, text: "WebUI review-thread broker is unavailable on this server." }],
          isError: true,
        };
      }
      const buildMeta = readBuildIdentity(buildMetaPath);
      const buildId = buildMeta.buildId ?? process.env.KONTROL_BUILD_ID ?? "unknown";
      const schemaStatus = readLiveSchemaStatus(buildId);
      if (!schemaStatus.schemaContractOk) {
        return {
          content: [{ type: "text" as const, text: `Refusing WebUI qualification: live database schema contract is invalid (${schemaStatus.schemaContractDetail ?? "unknown"}).` }],
          isError: true,
        };
      }

      let effectiveProfileId = profileId;
      let effectiveProvider = provider?.trim().toLowerCase() || undefined;
      let verifiedBindingId: string | undefined;
      let verifiedBindingRevision: number | undefined;

      if (!projectBindingId) {
        const canonical = resolveReviewContextForWorkspace({
          database: config.db,
          workspaceSessionId: workspaceId,
          requestedProvider: effectiveProvider,
          requestedTransport: "native_cdp",
          actingPrincipalId: config.principalId,
          requireVerifiedIsolation: true,
          requirePrivateSharing: true,
        });
        if (!canonical.ok) {
          if (canonical.code !== "workspace_session_not_found" && canonical.code !== "workspace_project_missing") {
            return {
              content: [{ type: "text" as const, text: `WebUI Project resolution failed (${canonical.code}): ${canonical.message}` }],
              isError: true,
            };
          }
        } else if (canonical.context.hasExistingVerifiedBinding) {
          verifiedBindingId = canonical.context.webuiProjectBindingId;
          verifiedBindingRevision = canonical.context.webuiProjectBindingRevision;
          effectiveProfileId = effectiveProfileId ?? canonical.context.browserProfileId;
          effectiveProvider = effectiveProvider ?? canonical.context.provider;
        }
      }

      const resolvedProfile = config.webuiProjectService?.resolveBrowserProfile(effectiveProfileId, {
        requireAuthenticated: true,
        ...(effectiveProvider ? { provider: effectiveProvider } : {}),
      });
      if (!resolvedProfile || !resolvedProfile.ok) {
        return {
          content: [{ type: "text" as const, text: `Authenticated browser profile unavailable for qualification: ${resolvedProfile && !resolvedProfile.ok ? resolvedProfile.message : "missing"}` }],
          isError: true,
        };
      }
      effectiveProvider = effectiveProvider ?? resolvedProfile.provider ?? "chatgpt";

      if (projectBindingId) {
        const wsRow = config.db.sqlite.prepare("select project_id from workspace_sessions where id = ? limit 1")
          .get(workspaceId) as { project_id?: string | null } | undefined;
        const bindingCheck = validateRouteProjectBinding({
          database: config.db,
          bindingId: projectBindingId,
          expectedBindingRevision: projectBindingRevision,
          expectedBrowserProfileId: resolvedProfile.profileId,
          expectedWorkspaceProjectId: wsRow?.project_id ?? undefined,
          requireVerifiedIsolation: true,
        });
        if (!bindingCheck.ok) {
          return {
            content: [{ type: "text" as const, text: `WebUI Project binding validation failed (${bindingCheck.code}): ${bindingCheck.message}` }],
            isError: true,
          };
        }
        verifiedBindingId = bindingCheck.binding.id;
        verifiedBindingRevision = bindingCheck.binding.revision;
        effectiveProvider = bindingCheck.binding.provider;
      }

      const ownerContextId = (config.connectionContext ? mcpOwnerContextId(config.connectionContext) : undefined)
        ?? `v2:principal:${config.principalId ?? "reviewer"}|transport:qualify`;
      const ws = config.workSessions.create({
        workspaceSessionId: workspaceId,
        submittedBy: "webui-qualification",
        title: `WebUI qualification fixture (${protocol})`,
        ownerContextId,
        principalId: config.principalId,
      });

      const effectiveSettlementMode: "reviewer_only" | "delivery_scoped_client" =
        settlementMode ?? config.serverConfig?.webuiSettlementMode ?? "delivery_scoped_client";
      const effectiveConversationMode: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation" =
        conversationMode ?? (verifiedBindingId ? "persistent_project_thread" : "isolated_review");
      const requestedReturnPathPrincipalId = returnPathPrincipalId?.trim() || undefined;
      const requestedConnectorIdentity = connectorIdentity?.trim() || undefined;

      let routeId: string | undefined;
      let routeEpoch: number | undefined;
      let threadId: string | undefined;
      let messageId: string | undefined;
      try {
        const { materializeReviewRoute } = await import("../review-routing/materializer.js");
        const { route, thread } = await materializeReviewRoute(
          {
            database: config.db,
            reviewRoutes: config.reviewRoutes,
            reviewThreads: config.reviewThreads,
            reviewBrowserController: config.reviewBrowserController,
            resolveDefaultReturnPath: (prov) =>
              config.serverConfig ? resolveConfiguredWebUiReturnPath(config.serverConfig, prov) : {},
            eventStore: config.eventStore,
          },
          {
            workSessionId: ws.id,
            enabled: true,
            ownerPrincipalId: config.principalId ?? "reviewer",
            ownerContextId,
            mode: effectiveConversationMode,
            purpose: protocol === "kontrol.webui-supervisor-decision.v1" ? "supervisor_transport" : "review_loop",
            deliveryTransport: "native_cdp",
            settlementMode: effectiveSettlementMode,
            ...(requestedReturnPathPrincipalId ? { expectedReturnPathPrincipalId: requestedReturnPathPrincipalId } : {}),
            ...(requestedConnectorIdentity ? { expectedConnectorIdentity: requestedConnectorIdentity } : {}),
            browserProfileId: resolvedProfile.profileId,
            webuiProvider: effectiveProvider,
            ...(verifiedBindingId ? {
              webuiProjectBindingId: verifiedBindingId,
              webuiProjectBindingRevision: verifiedBindingRevision,
            } : {}),
            maxReviewRounds: 2,
            requireProfileOwnership: false,
            attachThread: true,
          },
        );
        routeId = route.id;
        routeEpoch = route.routeEpoch;
        if (!thread) {
          throw new Error(`Qualification fixture route ${route.id} failed to attach an automated review thread.`);
        }
        threadId = thread.id;

        let queuedMessage: { id: string; revision: number } | undefined;
        if (protocol === "kontrol.webui-agent-message.v1") {
          if (!config.agentMessages) {
            return { content: [{ type: "text" as const, text: "Agent message store unavailable." }], isError: true };
          }
          const msg = config.agentMessages.post({
            workSessionId: ws.id,
            kind: "clarification_request",
            title: "WebUI qualification ping",
            body: "Qualification turn: please call resolve_agent_message with a short acknowledgement.",
            author: "qualification-fixture",
          });
          queuedMessage = config.reviewThreads.queueAgentMessage({
            threadId: thread.id,
            agentMessageId: msg.id,
            kind: "clarification_request",
            title: msg.title,
            body: msg.body,
          });
        } else if (protocol === "kontrol.webui-supervisor-decision.v1") {
          if (!config.modelDecisions || !config.missionLedger || !config.supervisorRuns) {
            return { content: [{ type: "text" as const, text: "Supervisor mission/decision stores unavailable." }], isError: true };
          }
          const mission = config.missionLedger.createMission({
            workSessionId: ws.id,
            workspaceSessionId: workspaceId,
            objective: "WebUI supervisor decision qualification turn.",
            acceptanceCriteria: [{
              description: "Settle WebUI supervisor qualification turn through authenticated submit_supervisor_decision.",
              verificationType: "manual_review",
            }],
          });
          const supRun = config.supervisorRuns.create({
            missionId: mission.id,
            workSessionId: ws.id,
            workspaceSessionId: workspaceId,
            decisionMode: "webui_guarded",
            maxCycles: 1,
          });
          const sub = config.workSessions.submitForReview({
            workSessionId: ws.id,
            diff: "",
            message: "WebUI supervisor qualification fixture",
            snapshotKind: "filesystem",
            snapshotRef: `fs:${"0".repeat(64)}`,
          });
          const evalRun = config.supervisorRuns.transition({
            id: supRun.id,
            expectedStatus: supRun.status,
            expectedRevision: supRun.revision,
            nextStatus: "evaluation_pending",
            lastSubmissionId: sub.id,
          }) ?? supRun;
          const canonicalInput = JSON.stringify({
            qualificationFixture: true,
            workSessionId: ws.id,
            workspaceSessionId: workspaceId,
            missionId: mission.id,
            submissionId: sub.id,
            objective: "WebUI supervisor decision qualification turn.",
          });
          const inputSha256 = createHash("sha256").update(canonicalInput, "utf8").digest("hex");
          const decision = config.modelDecisions.createOrGet({
            supervisorRunId: evalRun.id,
            workSessionId: ws.id,
            missionId: mission.id,
            supervisorRevision: evalRun.revision,
            cycleNumber: 1,
            submissionId: sub.id,
            reviewEpoch: sub.reviewEpoch,
            snapshotKind: "filesystem",
            snapshotRef: `fs:${"0".repeat(64)}`,
            diffSha256: sub.diffSha256 ?? inputSha256,
            decisionMode: "webui_guarded",
            provider: `${effectiveProvider}-webui`,
            endpointIdentity: resolvedProfile.profileId,
            model: "webui-default",
            promptSchemaVersion: "kontrol.webui-supervisor-decision.v1",
            inputSha256,
            canonicalInputJson: canonicalInput,
            logicalRequestKey: `qual:${ws.id}:${evalRun.revision}`,
            inspectionComplete: true,
            inputTruncated: false,
          });
          queuedMessage = config.reviewThreads.queueSupervisorDecision({
            threadId: thread.id,
            decisionId: decision.id,
            payload: {
              decisionId: decision.id,
              workSessionId: ws.id,
              submissionId: sub.id,
              reviewEpoch: sub.reviewEpoch,
              inputSha256,
              supervisorRevision: evalRun.revision,
              inspectionComplete: true,
              inputTruncated: false,
            },
          });
        } else if (protocol === "kontrol.human-approval-notice.v1") {
          const noticeApprovalId = `qual_approval_${randomUUID()}`;
          queuedMessage = config.reviewThreads.queueHumanApprovalNotice({
            threadId: thread.id,
            approvalId: noticeApprovalId,
            workspaceSessionId: workspaceId,
            workSessionId: ws.id,
            title: "WebUI qualification human approval notice (carries zero approval authority)",
            createdAt: new Date().toISOString(),
          });
        } else {
          // Exercise the real production reviewWorkflow.submitForReview path so
          // the handoff carries a canonical version=1 review packet.
          const submitted = await config.reviewWorkflow.submitForReview({
            workSessionId: ws.id,
            diff: "",
            message: "WebUI qualification review prompt fixture",
            snapshotKind: "filesystem",
            snapshotRef: `fs:${"0".repeat(64)}`,
            invocationOrigin: "client",
          });
          const messages = config.reviewThreads.listMessages(thread.id);
          queuedMessage = messages.find((m) => m.handoffId === submitted.handoffId) ?? messages[0];
        }

        if (!queuedMessage) {
          return {
            content: [{ type: "text" as const, text: `Failed to enqueue durable WebUI turn for ${protocol}.` }],
            isError: true,
          };
        }
        messageId = queuedMessage.id;

        config.dispatchOutbox.enqueue({
          eventType: "reviewer.browser_turn.ready",
          aggregateId: queuedMessage.id,
          aggregateRevision: queuedMessage.revision,
          payload: {
            messageId: queuedMessage.id,
            threadId: thread.id,
            profileId: resolvedProfile.profileId,
            routeEpoch: route.routeEpoch,
            revision: queuedMessage.revision,
            conversationPolicy: "fresh",
            qualificationBootstrap: true,
          },
        });

        // Poll ONLY for durable authenticated settlement:
        //   - agent_message / supervisor_decision / human_approval_notice settle to `settled`
        //   - review_handoff settles to `feedback_committed`
        // Accepted prompt or browser generation alone is NEVER settlement.
        const deadline = Date.now() + timeoutMs;
        let settled = false;
        let lastStatus = "queued";
        while (Date.now() < deadline) {
          const row = config.reviewThreads.listMessages(thread.id).find((m) => m.id === queuedMessage!.id);
          lastStatus = row?.status ?? "missing";
          if (lastStatus === "settled" || (protocol === "kontrol.review-browser-prompt.v1" && lastStatus === "feedback_committed")) {
            settled = true;
            break;
          }
          if (lastStatus === "failed") break;
          await new Promise((resolveWait) => setTimeout(resolveWait, Math.min(250, Math.max(25, deadline - Date.now()))));
        }

        // Verify actual observed settlement provenance directly from immutable
        // delivery_settlement_commits — NEVER infer or reconstruct connector
        // identity from configuration or principal aliases!
        const observedCommit = settled
          ? findLatestDeliverySettlementCommitForSession(config.db, ws.id, protocol)
          : undefined;
        const observedPrincipal = observedCommit?.principalId;
        const observedConnector = observedCommit?.connectorIdentity;

        let provenanceError: string | undefined;
        if (settled) {
          if (!observedCommit) {
            provenanceError = `Protocol ${protocol} settled without an immutable delivery_settlement_commits provenance record.`;
          } else if (!observedConnector) {
            provenanceError = `Protocol ${protocol} settled without persisted observed connectorIdentity provenance.`;
          } else if (requestedReturnPathPrincipalId && observedPrincipal !== requestedReturnPathPrincipalId) {
            provenanceError = `Observed settlement principal "${observedPrincipal}" does not match requested returnPathPrincipalId "${requestedReturnPathPrincipalId}".`;
          } else if (requestedConnectorIdentity && observedConnector !== requestedConnectorIdentity) {
            provenanceError = `Observed settlement connector "${observedConnector}" does not match requested connectorIdentity "${requestedConnectorIdentity}".`;
          }
        }
        if (provenanceError) {
          settled = false;
        }

        const detail = settled
          ? `Protocol ${protocol} durably settled on thread ${thread.id} by principal=${observedPrincipal} delivery=${observedCommit!.deliveryId}.`
          : provenanceError ?? `Protocol ${protocol} did not reach authenticated settlement (lastStatus=${lastStatus}).`;
        return {
          content: [{ type: "text" as const, text: detail }],
          isError: !settled,
          structuredContent: {
            protocol,
            ...(observedCommit?.deliveryId ? { deliveryId: observedCommit.deliveryId } : {}),
            workSessionId: ws.id,
            routeId,
            ...(routeEpoch !== undefined ? { routeEpoch } : {}),
            threadId,
            messageId,
            provider: effectiveProvider,
            settlementMode: effectiveSettlementMode,
            conversationMode: effectiveConversationMode,
            ...(observedPrincipal ? { authenticatedSettlementPrincipalId: observedPrincipal } : {}),
            ...(observedConnector ? { authenticatedConnectorIdentity: observedConnector } : {}),
            ...(observedCommit?.outcomeId ? { settlementOutcomeId: observedCommit.outcomeId } : {}),
            ...(verifiedBindingId ? { webuiProjectBindingId: verifiedBindingId } : {}),
            ...(verifiedBindingRevision !== undefined ? { webuiProjectBindingRevision: verifiedBindingRevision } : {}),
            settled,
            detail,
          },
        };
      } finally {
        // Deterministically clean up disposable qualification workflow state on
        // success, timeout, or error so fixtures never leak into product surfaces.
        try {
          if (routeId) {
            config.reviewRoutes.setStatus({ workSessionId: ws.id, status: "closed" });
          }
        } catch { /* ignore cleanup error */ }
        try {
          config.reviewThreads.closeForSession(ws.id);
        } catch { /* ignore cleanup error */ }
        try {
          config.workSessions.releaseWorkspaceLeasesForSession(ws.id);
        } catch { /* ignore cleanup error */ }
        try {
          config.workSessions.updateStatus(ws.id, "cancelled");
        } catch { /* ignore cleanup error */ }
      }
    },
  );
}
