/**
 * Live `kontrol webui qualify` runner using K-003 durable resumable
 * qualification lifecycle (`start_webui_qualification` -> bounded
 * `await_webui_qualification` -> `finalize_webui_qualification`).
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../../config.js";
import { openDatabase } from "../../db/client.js";
import {
  deriveWebUiSubjectFingerprint,
  type WebUiSubjectMaterial,
} from "../../qualification/runtime-qualification.js";
import { RuntimeQualificationReceiptStore } from "../../qualification/runtime-receipts.js";
import { loadKontrolFiles } from "../../user-config.js";
import { QualificationProgressReporter } from "../qualification-progress.js";
import { buildLoopbackProbeHeaders, readCliFlag } from "./setup.js";

export async function runWebUiQualify(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, unknown>> {
  const files = loadKontrolFiles(env);
  const rawSettlement = readCliFlag(args, "--settlement-mode")
    ?? files.config.webuiSettlementMode
    ?? env.KONTROL_WEBUI_SETTLEMENT_MODE?.trim()
    ?? "reviewer_only";
  const settlementMode: "reviewer_only" | "delivery_scoped_client" =
    rawSettlement === "delivery_scoped_client" ? "delivery_scoped_client" : "reviewer_only";
  const provider = (
    readCliFlag(args, "--provider")
    ?? files.config.webuiProvider
    ?? env.KONTROL_WEBUI_PROVIDER
    ?? "chatgpt"
  ).trim().toLowerCase();
  const requestedMode = readCliFlag(args, "--mode") as
    | "isolated_review"
    | "persistent_session_thread"
    | "persistent_project_thread"
    | "pinned_conversation"
    | undefined;
  const perProviderCfg = files.config.webuiReturnPaths?.[provider];
  const returnPathPrincipalId =
    readCliFlag(args, "--principal-id")
    ?? (settlementMode === "delivery_scoped_client"
      ? (perProviderCfg?.authenticatedPrincipalId ?? files.config.webuiReturnPathPrincipalId ?? env.KONTROL_WEBUI_RETURN_PATH_PRINCIPAL_ID?.trim())
      : undefined);
  const connectorIdentity =
    readCliFlag(args, "--connector-id")
    ?? (settlementMode === "delivery_scoped_client"
      ? (perProviderCfg?.connectorIdentity ?? files.config.webuiConnectorIdentity ?? env.KONTROL_WEBUI_CONNECTOR_IDENTITY?.trim())
      : undefined);
  const includeApprovalNotice = args.includes("--include-approval-notice");
  const perProtocolTimeoutMs = Number(readCliFlag(args, "--timeout-ms") ?? 180_000);
  const progress = new QualificationProgressReporter({ json: args.includes("--json") });

  const probeHeaders = buildLoopbackProbeHeaders(files, env);
  if (settlementMode === "reviewer_only" && (!files.auth.webuiReviewerSecret || files.auth.webuiReviewerSecret.length < 32)) {
    throw new Error("Missing valid webuiReviewerSecret in ~/.kontrol/auth.json; run 'kontrol webui setup' first or pass --settlement-mode delivery_scoped_client.");
  }
  if (!probeHeaders) {
    throw new Error("Missing loopback readiness credential (webuiReviewerSecret, ownerToken, or diagnosticsSecret) in ~/.kontrol/auth.json.");
  }
  const reviewerSecret = env.KONTROL_ACP_REVIEWER_SECRET || files.auth.tunnelReviewerSecret;
  if (!reviewerSecret) {
    throw new Error("KONTROL_ACP_REVIEWER_SECRET (or acpReviewerSecret in ~/.kontrol/auth.json) is required to run 'kontrol webui qualify'.");
  }
  const host = files.config.host ?? "127.0.0.1";
  const port = files.config.port ?? 7676;
  const localHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const readyzParams = new URLSearchParams({ provider, settlementMode });
  if (requestedMode) readyzParams.set("mode", requestedMode);
  if (returnPathPrincipalId) readyzParams.set("principalId", returnPathPrincipalId);
  if (connectorIdentity) readyzParams.set("connectorIdentity", connectorIdentity);
  const readyzUrl = `http://${localHost}:${port}/internal/webui-readyz?${readyzParams.toString()}`;
  const mcpUrl = `http://${localHost}:${port}/mcp`;

  progress.emit("core_readiness", "started", `Checking /internal/webui-readyz for provider=${provider} settlementMode=${settlementMode}`, {
    provider,
    settlementMode,
    ...(returnPathPrincipalId ? { principalId: returnPathPrincipalId } : {}),
    ...(connectorIdentity ? { connectorIdentity } : {}),
  });
  const readyRes = await fetch(readyzUrl, {
    headers: probeHeaders,
    signal: AbortSignal.timeout(5_000),
  });
  const readyBody = await readyRes.json() as {
    ok?: boolean;
    ready?: boolean;
    provider?: string;
    mode?: string;
    settlementMode?: "reviewer_only" | "delivery_scoped_client";
    buildId?: string;
    toolSurfaceVersion?: string;
    webuiSubjectFingerprint?: string;
    webuiSubject?: WebUiSubjectMaterial;
    failures?: string[];
  };
  if (!readyRes.ok || readyBody.ready !== true) {
    progress.emit("core_readiness", "failed", `WebUI readiness failed: ${(readyBody.failures ?? [`HTTP ${readyRes.status}`]).join("; ")}`, {
      provider,
      settlementMode,
    });
    throw new Error(
      `Cannot run 'kontrol webui qualify': server WebUI transport is not ready for provider=${provider} settlementMode=${settlementMode}:\n${(readyBody.failures ?? [`HTTP ${readyRes.status}`]).map((f) => `  - ${f}`).join("\n")}`,
    );
  }
  if (!readyBody.buildId || !readyBody.toolSurfaceVersion || !readyBody.webuiSubject) {
    throw new Error("Running server /internal/webui-readyz did not return buildId, toolSurfaceVersion, and webuiSubject.");
  }
  const subject = readyBody.webuiSubject;
  const effectiveConversationMode = requestedMode ?? (
    readyBody.mode === "isolated_review"
    || readyBody.mode === "persistent_session_thread"
    || readyBody.mode === "persistent_project_thread"
    || readyBody.mode === "pinned_conversation"
      ? readyBody.mode
      : undefined
  );
  progress.emit("return_path_identity", "ok", `Core ready (build=${readyBody.buildId}); return-path verified for settlementMode=${settlementMode}`, {
    provider,
    settlementMode,
    ...(returnPathPrincipalId ? { principalId: returnPathPrincipalId } : {}),
    ...(connectorIdentity ? { connectorIdentity } : {}),
  });

  const workspacePath = readCliFlag(args, "--workspace")
    ?? env.KONTROL_UAT_WORKSPACE
    ?? process.cwd();

  const client = new Client({ name: "kontrol-webui-qualify", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        "x-kontrol-reviewer-token": reviewerSecret,
        ...(env.KONTROL_TUNNEL_TOKEN ? { authorization: `Bearer ${env.KONTROL_TUNNEL_TOKEN}` } : {}),
      },
    },
  });
  await client.connect(transport);
  const protocolEvidence: Record<string, unknown> = {};
  try {
    progress.emit("workspace", "started", `Opening workspace ${workspacePath}`);
    const opened = await client.callTool({ name: "open_workspace", arguments: { path: workspacePath } });
    const workspaceId = (opened as { structuredContent?: { workspaceId?: string } }).structuredContent?.workspaceId;
    if (!workspaceId) throw new Error("open_workspace failed during webui qualify");
    progress.emit("workspace", "ok", "Workspace opened", { workspaceId });

    const identityTool = await client.callTool({
      name: "get_runtime_qualification_identity",
      arguments: {
        workspaceId,
        provider,
        ...(effectiveConversationMode ? { conversationMode: effectiveConversationMode } : {}),
        settlementMode,
        ...(returnPathPrincipalId ? { returnPathPrincipalId } : {}),
        ...(connectorIdentity ? { connectorIdentity } : {}),
      },
    });
    const liveIdentity = (identityTool as { structuredContent?: {
      buildId?: string;
      serverVersion?: string;
      toolSurfaceVersion?: string;
      webuiSubject?: WebUiSubjectMaterial;
      webuiSubjectFingerprint?: string;
    } }).structuredContent;
    const effectiveBuildId = liveIdentity?.buildId ?? readyBody.buildId;
    const effectiveServerVersion = liveIdentity?.serverVersion ?? "1.0.4";
    const effectiveToolSurfaceVersion = liveIdentity?.toolSurfaceVersion ?? readyBody.toolSurfaceVersion;
    const scopedSubject = liveIdentity?.webuiSubject ?? subject;

    progress.emit("browser_process", "started", `Inspecting reviewer browser health for profile=${scopedSubject.browserProfileId ?? "default"}`, {
      workspaceId,
      provider,
    });
    const routeCheck = await client.callTool({
      name: "inspect_reviewer_browser_health",
      arguments: { profileId: scopedSubject.browserProfileId },
    });
    const routeStatus = (routeCheck as { structuredContent?: Record<string, unknown> }).structuredContent;
    const browserOwnership = typeof routeStatus?.browserOwnership === "string" ? routeStatus.browserOwnership : "unknown";
    const browserProcess = typeof routeStatus?.browserProcess === "string" ? routeStatus.browserProcess : "unknown";
    const cdpConnection = typeof routeStatus?.cdpConnection === "string" ? routeStatus.cdpConnection : "unknown";
    const consentRequired = routeStatus?.consentRequired === true;
    const attachDiag = routeStatus?.attachDiagnostic as { code?: string; message?: string } | undefined;
    if (consentRequired) {
      progress.emit("browser_process", "blocked", `Chrome remote-debugging consent required: ${attachDiag?.message ?? "click Allow in Chrome and retry"}`, {
        workspaceId,
        provider,
      });
    } else {
      progress.emit("browser_process", cdpConnection === "connected" ? "ok" : "waiting", `Browser ownership=${browserOwnership} process=${browserProcess} cdp=${cdpConnection}`, {
        workspaceId,
        provider,
      });
    }
    if (!routeStatus || routeStatus.authState !== "authenticated") {
      const authState = String(routeStatus?.authState ?? "unknown");
      progress.emit("browser_auth", "blocked", `Browser profile ${scopedSubject.browserProfileId ?? "default"} authState=${authState} (expected authenticated)`, {
        workspaceId,
        provider,
      });
      throw new Error(
        `Browser profile ${scopedSubject.browserProfileId ?? "default"} is not authenticated for live WebUI qualification (authState=${authState}, cdp=${cdpConnection}${consentRequired ? ", consentRequired=true" : ""}).`
        + (authState === "manual_auth_required"
          ? " Verify your Chrome tab is signed into the provider and run complete_reviewer_browser_auth."
          : ""),
      );
    }
    progress.emit("browser_auth", "ok", `Browser profile ${scopedSubject.browserProfileId ?? "default"} authenticated`, {
      workspaceId,
      provider,
    });

    const protocolsToQualify: Array<
      | "kontrol.webui-agent-message.v1"
      | "kontrol.review-browser-prompt.v1"
      | "kontrol.webui-supervisor-decision.v1"
      | "kontrol.human-approval-notice.v1"
    > = [
      "kontrol.webui-agent-message.v1",
      "kontrol.review-browser-prompt.v1",
      "kontrol.webui-supervisor-decision.v1",
      ...(includeApprovalNotice ? ["kontrol.human-approval-notice.v1" as const] : []),
    ];

    const observedPrincipals = new Set<string>();
    const observedConnectors = new Set<string>();
    for (let idx = 0; idx < protocolsToQualify.length; idx += 1) {
      const protocol = protocolsToQualify[idx]!;
      progress.emit(
        "browser_delivery",
        "started",
        `Starting durable protocol qualification ${idx + 1}/${protocolsToQualify.length}: ${protocol}`,
        { workspaceId, provider, settlementMode },
      );

      // K-003: Admit durable qualification run immediately (non-blocking) so
      // durable IDs are surfaced immediately and transport timeouts cannot destroy state.
      const started = await client.callTool({
        name: "start_webui_qualification",
        arguments: {
          workspaceId,
          protocol,
          provider,
          settlementMode,
          ...(effectiveConversationMode ? { conversationMode: effectiveConversationMode } : {}),
          ...(returnPathPrincipalId ? { returnPathPrincipalId } : {}),
          ...(connectorIdentity ? { connectorIdentity } : {}),
          profileId: scopedSubject.browserProfileId,
          ...(scopedSubject.webuiProjectBindingId ? {
            projectBindingId: scopedSubject.webuiProjectBindingId,
            ...(scopedSubject.webuiProjectBindingRevision ? { projectBindingRevision: Number(scopedSubject.webuiProjectBindingRevision) } : {}),
          } : {}),
        },
      });
      const startedRun = (started as { structuredContent?: Record<string, unknown>; isError?: boolean }).structuredContent;
      if ((started as { isError?: boolean }).isError || !startedRun?.qualificationId) {
        throw new Error(`Failed to admit durable WebUI qualification for ${protocol}: ${JSON.stringify(startedRun ?? started)}`);
      }
      const qualificationId = String(startedRun.qualificationId);
      progress.emit("work_session", "ok", `Admitted durable qualification run ${qualificationId} (${protocol})`, {
        workspaceId,
        workSessionId: qualificationId,
        ...(typeof startedRun.routeId === "string" ? { routeId: startedRun.routeId } : {}),
        ...(typeof startedRun.deliveryId === "string" ? { deliveryId: startedRun.deliveryId } : {}),
        provider,
        settlementMode,
      });

      // Bounded await loop (each MCP call waits <= 15s, well below the 60s transport timeout).
      const deadline = Date.now() + perProtocolTimeoutMs;
      let latestRun: Record<string, unknown> = startedRun;
      while (Date.now() < deadline) {
        const awaited = await client.callTool({
          name: "await_webui_qualification",
          arguments: {
            qualificationId,
            protocol,
            ...(returnPathPrincipalId ? { returnPathPrincipalId } : {}),
            ...(connectorIdentity ? { connectorIdentity } : {}),
            waitMs: Math.min(15_000, Math.max(1_000, deadline - Date.now())),
          },
        });
        const runState = (awaited as { structuredContent?: Record<string, unknown>; isError?: boolean }).structuredContent;
        if ((awaited as { isError?: boolean }).isError || !runState) {
          throw new Error(`Failed observing WebUI qualification ${qualificationId} (${protocol}): ${JSON.stringify(awaited)}`);
        }
        latestRun = runState;
        const state = String(latestRun.state ?? "");
        if (state === "passed") break;
        if (state === "blocked" || state === "uncertain") {
          // K-003/K-004: Preserve durable state without cancelling so the operator
          // can resolve auth/draft/uncertainty and inspect/resume or explicitly cancel.
          progress.emit("blocked", "blocked", `${String(latestRun.detail ?? state)} (run preserved; inspect with 'kontrol qualify inspect ${qualificationId}')`, {
            workspaceId,
            workSessionId: qualificationId,
            ...(typeof latestRun.deliveryId === "string" ? { deliveryId: latestRun.deliveryId } : {}),
            provider,
            settlementMode,
          });
          throw new Error(
            `WebUI qualification ${qualificationId} (${protocol}) stopped in state=${state}: ${String(latestRun.detail ?? "")}. `
            + `Durable state preserved (NOT cancelled). Run 'kontrol qualify inspect ${qualificationId}' or 'kontrol qualify cancel ${qualificationId}'.`,
          );
        }
        if (state === "failed" || state === "cancelled") {
          progress.emit("failed", "failed", String(latestRun.detail ?? state), {
            workspaceId,
            workSessionId: qualificationId,
            provider,
            settlementMode,
          });
          throw new Error(`WebUI qualification ${qualificationId} (${protocol}) terminated with state=${state}: ${String(latestRun.detail ?? "")}`);
        }
        progress.emit("settlement", "waiting", String(latestRun.detail ?? `state=${state}`), {
          workspaceId,
          workSessionId: qualificationId,
          ...(typeof latestRun.deliveryId === "string" ? { deliveryId: latestRun.deliveryId } : {}),
          provider,
          settlementMode,
        });
      }

      if (latestRun.state !== "passed") {
        throw new Error(
          `Timed out waiting for WebUI qualification ${qualificationId} (${protocol}) after ${perProtocolTimeoutMs}ms (last state=${String(latestRun.state)}). `
          + `Durable state preserved; inspect with 'kontrol qualify inspect ${qualificationId}' or cancel with 'kontrol qualify cancel ${qualificationId}'.`,
        );
      }

      const finalized = await client.callTool({
        name: "finalize_webui_qualification",
        arguments: {
          qualificationId,
          protocol,
          ...(returnPathPrincipalId ? { returnPathPrincipalId } : {}),
          ...(connectorIdentity ? { connectorIdentity } : {}),
        },
      });
      const structured = (finalized as { structuredContent?: Record<string, unknown>; isError?: boolean }).structuredContent;
      if ((finalized as { isError?: boolean }).isError || structured?.settled !== true) {
        throw new Error(`Failed finalizing WebUI qualification ${qualificationId} (${protocol}): ${JSON.stringify(structured ?? finalized)}`);
      }
      const obsPrincipal = typeof structured.authenticatedSettlementPrincipalId === "string" ? structured.authenticatedSettlementPrincipalId.trim() : "";
      const obsConnector = typeof structured.authenticatedConnectorIdentity === "string" ? structured.authenticatedConnectorIdentity.trim() : "";
      if (!obsPrincipal || typeof structured.deliveryId !== "string" || typeof structured.settlementOutcomeId !== "string") {
        throw new Error(
          `WebUI protocol qualification for ${protocol} lacked observed settlement provenance (deliveryId, authenticatedSettlementPrincipalId, settlementOutcomeId).`,
        );
      }
      observedPrincipals.add(obsPrincipal);
      if (obsConnector) observedConnectors.add(obsConnector);
      protocolEvidence[protocol] = structured;
      progress.emit("settlement", "ok", `Protocol probe ${idx + 1}/${protocolsToQualify.length} settled: ${protocol}`, {
        workspaceId,
        workSessionId: qualificationId,
        provider,
        settlementMode,
        deliveryId: structured.deliveryId,
        settlementCommitId: structured.settlementOutcomeId,
        principalId: obsPrincipal,
        ...(obsConnector ? { connectorIdentity: obsConnector } : {}),
      });
    }

    if (observedPrincipals.size !== 1) {
      throw new Error(
        `WebUI qualification settled across multiple principals (${[...observedPrincipals].join(", ")}); refusing to certify a mixed-identity receipt.`,
      );
    }
    const verifiedObservedPrincipal = [...observedPrincipals][0]!;
    const verifiedObservedConnector = observedConnectors.size === 1 ? [...observedConnectors][0]! : undefined;
    if (returnPathPrincipalId && verifiedObservedPrincipal !== returnPathPrincipalId) {
      throw new Error(
        `WebUI qualification observed settlement principal "${verifiedObservedPrincipal}" does not match requested "${returnPathPrincipalId}".`,
      );
    }
    if (connectorIdentity && verifiedObservedConnector && verifiedObservedConnector !== connectorIdentity) {
      throw new Error(
        `WebUI qualification observed connector "${verifiedObservedConnector}" does not match requested "${connectorIdentity}".`,
      );
    }

    const identityAfterTool = await client.callTool({
      name: "get_runtime_qualification_identity",
      arguments: {
        workspaceId,
        provider,
        ...(effectiveConversationMode ? { conversationMode: effectiveConversationMode } : {}),
        settlementMode,
        ...(settlementMode === "delivery_scoped_client" ? {
          returnPathPrincipalId: returnPathPrincipalId ?? verifiedObservedPrincipal,
          ...(connectorIdentity ?? verifiedObservedConnector ? { connectorIdentity: connectorIdentity ?? verifiedObservedConnector } : {}),
        } : {}),
      },
    });
    const postIdentity = (identityAfterTool as { structuredContent?: {
      buildId?: string;
      serverVersion?: string;
      toolSurfaceVersion?: string;
      webuiSubject?: WebUiSubjectMaterial;
      webuiSubjectFingerprint?: string;
    } }).structuredContent;
    if (!postIdentity?.buildId || !postIdentity.toolSurfaceVersion || !postIdentity.webuiSubject) {
      throw new Error("Post-qualification runtime identity revalidation failed; refusing to record receipt.");
    }
    if (
      postIdentity.buildId !== effectiveBuildId
      || postIdentity.toolSurfaceVersion !== effectiveToolSurfaceVersion
      || postIdentity.webuiSubject.browserAuthRevision !== scopedSubject.browserAuthRevision
      || postIdentity.webuiSubject.webuiProjectBindingId !== scopedSubject.webuiProjectBindingId
      || postIdentity.webuiSubject.webuiProjectBindingRevision !== scopedSubject.webuiProjectBindingRevision
      || postIdentity.webuiSubject.managedContextSha256 !== scopedSubject.managedContextSha256
    ) {
      throw new Error(
        "Runtime qualification subject drifted during the qualification sequence (build, auth revision, project binding revision, or managed context changed); refusing to certify a mixed-generation receipt.",
      );
    }
    const finalSubject = postIdentity.webuiSubject;
    const finalSubjectFp = postIdentity.webuiSubjectFingerprint ?? deriveWebUiSubjectFingerprint(finalSubject);

    const cfg = loadConfig(env);
    const db = openDatabase(cfg.stateDir);
    try {
      const store = new RuntimeQualificationReceiptStore(db.db);
      const receipt = store.record({
        kind: "webui_round_trip",
        buildId: effectiveBuildId,
        serverVersion: effectiveServerVersion,
        toolSurfaceVersion: effectiveToolSurfaceVersion,
        subjectFingerprint: finalSubjectFp,
        status: "passed",
        workspaceSessionId: workspaceId,
        browserProfileId: finalSubject.browserProfileId,
        browserAuthRevision: finalSubject.browserAuthRevision,
        webuiProjectBindingId: finalSubject.webuiProjectBindingId,
        webuiProjectBindingRevision: finalSubject.webuiProjectBindingRevision,
        evidence: {
          provider,
          settlementMode,
          ...(effectiveConversationMode ? { conversationMode: effectiveConversationMode } : {}),
          authenticatedSettlementPrincipalId: verifiedObservedPrincipal,
          ...(verifiedObservedConnector ? { authenticatedConnectorIdentity: verifiedObservedConnector } : {}),
          protocols: protocolEvidence,
          managedContextSha256: finalSubject.managedContextSha256,
          authenticatedSettlement: true,
        },
      });
      progress.emit("completed", "ok", `Recorded webui_round_trip qualification receipt ${receipt.id}`, {
        workspaceId,
        provider,
        settlementMode,
        principalId: verifiedObservedPrincipal,
        ...(verifiedObservedConnector ? { connectorIdentity: verifiedObservedConnector } : {}),
      });
      return {
        qualified: true,
        provider,
        settlementMode,
        ...(effectiveConversationMode ? { conversationMode: effectiveConversationMode } : {}),
        authenticatedSettlementPrincipalId: verifiedObservedPrincipal,
        ...(verifiedObservedConnector ? { authenticatedConnectorIdentity: verifiedObservedConnector } : {}),
        receiptId: receipt.id,
        buildId: receipt.buildId,
        subjectFingerprint: receipt.subjectFingerprint,
        protocols: Object.keys(protocolEvidence),
      };
    } finally {
      db.close();
    }
  } finally {
    await client.close().catch(() => undefined);
  }
}
