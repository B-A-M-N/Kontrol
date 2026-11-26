/**
 * WebUI preflight checks and persisted route validation for qualification
 * workflows (`kontrol qualify reviewed-task --webui-supervised`).
 */
import type { Client } from "@modelcontextprotocol/client";
import { openDatabase } from "../../db/client.js";
import { loadKontrolFiles } from "../../user-config.js";
import type { loadConfig } from "../../config.js";
import type { QualificationProgressReporter } from "../qualification-progress.js";
import { callMcpTool, type LiveServerIdentity } from "./context.js";

export interface WebUiPreflightOptions {
  client: Client;
  config: ReturnType<typeof loadConfig>;
  files: ReturnType<typeof loadKontrolFiles>;
  workspaceId: string;
  serverId: LiveServerIdentity;
  provider: string;
  conversationMode?: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation";
  settlementMode: "reviewer_only" | "delivery_scoped_client";
  requestedReturnPathPrincipalId?: string;
  requestedConnectorIdentity?: string;
  progress: QualificationProgressReporter;
}

export async function preflightWebUiQualification(opts: WebUiPreflightOptions): Promise<void> {
  const {
    client,
    config,
    files,
    workspaceId,
    serverId,
    provider,
    conversationMode,
    settlementMode,
    requestedReturnPathPrincipalId,
    requestedConnectorIdentity,
    progress,
  } = opts;
  const localHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  const probeHeaders: Record<string, string> = {};
  const webuiSecret = files.auth.webuiReviewerSecret || process.env.KONTROL_WEBUI_REVIEWER_SECRET;
  const ownerTok = files.auth.ownerToken || process.env.KONTROL_OAUTH_OWNER_TOKEN;
  const diagSecret = process.env.KONTROL_DIAGNOSTICS_SECRET;
  if (webuiSecret) probeHeaders["x-kontrol-webui-reviewer-token"] = webuiSecret;
  else if (ownerTok) probeHeaders["authorization"] = `Bearer ${ownerTok}`;
  else if (diagSecret) probeHeaders["x-kontrol-diagnostics-token"] = diagSecret;

  const readyzParams = new URLSearchParams({ provider, settlementMode });
  if (conversationMode) readyzParams.set("mode", conversationMode);
  if (requestedReturnPathPrincipalId) readyzParams.set("principalId", requestedReturnPathPrincipalId);
  if (requestedConnectorIdentity) readyzParams.set("connectorIdentity", requestedConnectorIdentity);

  progress.emit("return_path_identity", "started", `Preflighting /internal/webui-readyz for provider=${provider} settlementMode=${settlementMode}`, {
    workspaceId,
    provider,
    settlementMode,
    ...(requestedReturnPathPrincipalId ? { principalId: requestedReturnPathPrincipalId } : {}),
    ...(requestedConnectorIdentity ? { connectorIdentity: requestedConnectorIdentity } : {}),
  });
  if (Object.keys(probeHeaders).length === 0) {
    throw new Error("Missing loopback readiness credential (webuiReviewerSecret, ownerToken, or diagnosticsSecret) for --webui-supervised preflight.");
  }
  const readyRes = await fetch(`http://${localHost}:${config.port}/internal/webui-readyz?${readyzParams.toString()}`, {
    headers: probeHeaders,
    signal: AbortSignal.timeout(5_000),
  });
  const readyBody = await readyRes.json().catch(() => ({})) as {
    ready?: boolean;
    failures?: string[];
    webuiSubject?: { browserProfileId?: string };
  };
  if (!readyRes.ok || readyBody.ready !== true) {
    const failureText = (readyBody.failures ?? [`HTTP ${readyRes.status}`]).join("; ");
    progress.emit("catalog_compatibility", "failed", `WebUI preflight blocked before worker dispatch: ${failureText}`, {
      workspaceId,
      provider,
      settlementMode,
    });
    throw new Error(`--webui-supervised preflight failed before worker dispatch: ${failureText}`);
  }
  progress.emit("catalog_compatibility", "ok", "Return-path identity and connector catalog preflight passed", {
    workspaceId,
    provider,
    settlementMode,
  });

  const browserProfileId = String(
    readyBody.webuiSubject?.browserProfileId
    ?? (serverId.webuiSubject?.browserProfileId ?? config.webuiBrowserProfileId ?? "default-reviewer"),
  );
  progress.emit("browser_process", "started", `Verifying live browser health for profile=${browserProfileId}`, {
    workspaceId,
    provider,
  });
  const browserHealth = await callMcpTool(client, "inspect_reviewer_browser_health", { profileId: browserProfileId });
  const cdpConn = String(browserHealth.cdpConnection ?? "unknown");
  const authState = String(browserHealth.authState ?? "unknown");
  const browserOwnership = String(browserHealth.browserOwnership ?? "unknown");
  const consentRequired = browserHealth.consentRequired === true;
  const attachDiag = browserHealth.attachDiagnostic as { code?: string; message?: string } | undefined;
  if (consentRequired) {
    progress.emit("browser_process", "blocked", `Chrome remote-debugging consent required: ${attachDiag?.message ?? "click Allow in Chrome"}`, {
      workspaceId,
      provider,
    });
    throw new Error(`--webui-supervised preflight blocked: Chrome remote-debugging consent required (${attachDiag?.message ?? "click Allow in Chrome and retry"}).`);
  }
  if (authState !== "authenticated") {
    progress.emit("browser_auth", "blocked", `Browser profile ${browserProfileId} is not authenticated (authState=${authState}, cdp=${cdpConn}, ownership=${browserOwnership})`, {
      workspaceId,
      provider,
    });
    throw new Error(
      `--webui-supervised preflight blocked: browser profile "${browserProfileId}" authState=${authState} (expected authenticated; ownership=${browserOwnership}, cdp=${cdpConn}). `
      + "Sign into the provider in Chrome and run complete_reviewer_browser_auth before dispatching Hermes.",
    );
  }
  progress.emit("browser_auth", "ok", `Browser profile ${browserProfileId} ready (ownership=${browserOwnership}, cdp=${cdpConn}, authState=${authState})`, {
    workspaceId,
    provider,
  });
}

export function verifyPersistedWebUiRoute(input: {
  stateDir: string;
  workspaceId: string;
  workSessionId: string;
  dispatchedTransport: unknown;
  provider: string;
  conversationMode?: string;
  settlementMode: "reviewer_only" | "delivery_scoped_client";
  requestedReturnPathPrincipalId?: string;
  requestedConnectorIdentity?: string;
  progress: QualificationProgressReporter;
}): { observedConversationMode?: string } {
  if (input.dispatchedTransport !== "native_cdp") {
    throw new Error(
      `Browser-supervised qualification requires native_cdp review transport (got ${String(input.dispatchedTransport ?? "none")}).`,
    );
  }
  const dbRouteCheck = openDatabase(input.stateDir);
  try {
    const persistedRoute = dbRouteCheck.sqlite.prepare(`
      select id, mode, delivery_transport as deliveryTransport, settlement_mode as settlementMode,
             webui_provider as webuiProvider, expected_return_path_principal_id as expectedReturnPathPrincipalId,
             expected_connector_identity as expectedConnectorIdentity
        from review_routes
       where work_session_id = ?
       order by created_at desc
       limit 1
    `).get(input.workSessionId) as Record<string, unknown> | undefined;
    if (!persistedRoute) {
      throw new Error(`Expected persisted review_routes row for ${input.workSessionId}, found none.`);
    }
    const observedConversationMode = typeof persistedRoute.mode === "string"
      ? persistedRoute.mode
      : input.conversationMode;
    if (String(persistedRoute.webuiProvider ?? "").toLowerCase() !== input.provider) {
      throw new Error(`Persisted route provider "${String(persistedRoute.webuiProvider)}" does not match requested "${input.provider}".`);
    }
    if (input.conversationMode && String(persistedRoute.mode ?? "") !== input.conversationMode) {
      throw new Error(`Persisted route mode "${String(persistedRoute.mode)}" does not match requested "${input.conversationMode}".`);
    }
    if (String(persistedRoute.settlementMode ?? "") !== input.settlementMode) {
      throw new Error(`Persisted route settlementMode "${String(persistedRoute.settlementMode)}" does not match requested "${input.settlementMode}".`);
    }
    if (
      input.requestedReturnPathPrincipalId
      && String(persistedRoute.expectedReturnPathPrincipalId ?? "") !== input.requestedReturnPathPrincipalId
    ) {
      throw new Error(
        `Persisted route expectedReturnPathPrincipalId "${String(persistedRoute.expectedReturnPathPrincipalId ?? "")}" does not match requested "${input.requestedReturnPathPrincipalId}".`,
      );
    }
    if (
      input.requestedConnectorIdentity
      && String(persistedRoute.expectedConnectorIdentity ?? "") !== input.requestedConnectorIdentity
    ) {
      throw new Error(
        `Persisted route expectedConnectorIdentity "${String(persistedRoute.expectedConnectorIdentity ?? "")}" does not match requested "${input.requestedConnectorIdentity}".`,
      );
    }
    input.progress.emit("route", "ok", `Persisted route verified (mode=${String(persistedRoute.mode)} settlementMode=${String(persistedRoute.settlementMode)})`, {
      workspaceId: input.workspaceId,
      workSessionId: input.workSessionId,
      routeId: String(persistedRoute.id),
      provider: input.provider,
      settlementMode: input.settlementMode,
      ...(typeof persistedRoute.expectedReturnPathPrincipalId === "string" ? { principalId: persistedRoute.expectedReturnPathPrincipalId } : {}),
      ...(typeof persistedRoute.expectedConnectorIdentity === "string" ? { connectorIdentity: persistedRoute.expectedConnectorIdentity } : {}),
    });
    return { observedConversationMode };
  } finally {
    dbRouteCheck.close();
  }
}
