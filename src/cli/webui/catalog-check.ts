/**
 * `kontrol webui catalog-check` connector tool catalog compatibility checker.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { resolveActiveGeneration } from "../../deployment/active-generation.js";
import {
  evaluateCatalogCompatibility,
  type CatalogCompatibilityReport,
} from "../../mcp/catalog-compatibility.js";
import { readMcpToolSurface } from "../../mcp/tool-names.js";
import { loadKontrolFiles } from "../../user-config.js";
import { buildLoopbackProbeHeaders, readCliFlag } from "./setup.js";

export async function runWebUiCatalogCheck(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<CatalogCompatibilityReport> {
  const files = loadKontrolFiles(env);
  const role = (readCliFlag(args, "--role") ?? "reviewer").trim().toLowerCase();
  const host = files.config.host ?? "127.0.0.1";
  const port = files.config.port ?? 7676;
  const localHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const localMcpUrl = `http://${localHost}:${port}/mcp`;
  const explicitUrl = readCliFlag(args, "--url")?.trim();
  const mcpUrl = explicitUrl || localMcpUrl;
  const isLocalDirect = (() => {
    try {
      const target = new URL(mcpUrl);
      const local = new URL(localMcpUrl);
      return target.origin === local.origin && target.pathname === local.pathname;
    } catch {
      return !explicitUrl;
    }
  })();
  const ingress = isLocalDirect ? "local_loopback" : "configured_external_connector";

  const headers: Record<string, string> = {};
  if (role === "webui") {
    const secret = files.auth.webuiReviewerSecret?.trim();
    if (!secret) throw new Error("Missing webuiReviewerSecret in ~/.kontrol/auth.json for --role webui.");
    headers["x-kontrol-webui-reviewer-token"] = secret;
  } else if (role === "client") {
    const explicitConnectorToken = readCliFlag(args, "--connector-token")?.trim()
      || env.KONTROL_CONNECTOR_TOKEN?.trim()
      || files.auth.clientConnectors?.[0]?.secret?.trim();
    if (explicitConnectorToken && isLocalDirect) {
      headers["x-kontrol-connector-token"] = explicitConnectorToken;
    } else if (isLocalDirect) {
      const ownerToken = env.KONTROL_OWNER_TOKEN?.trim() || files.auth.ownerToken?.trim();
      if (ownerToken) headers.authorization = `Bearer ${ownerToken}`;
    } else if (readCliFlag(args, "--connector-token")?.trim()) {
      headers["x-kontrol-connector-token"] = readCliFlag(args, "--connector-token")!.trim();
    }
  } else if (role === "tunnel-reviewer" || role === "tunnel_reviewer") {
    const reviewerSecret = env.KONTROL_TUNNEL_REVIEWER_SECRET || env.KONTROL_ACP_REVIEWER_SECRET || files.auth.tunnelReviewerSecret;
    if (!reviewerSecret) throw new Error("Missing KONTROL_TUNNEL_REVIEWER_SECRET / KONTROL_ACP_REVIEWER_SECRET for --role tunnel-reviewer.");
    headers["x-kontrol-tunnel-reviewer"] = reviewerSecret;
  } else {
    const reviewerSecret = env.KONTROL_ACP_REVIEWER_SECRET || files.auth.tunnelReviewerSecret;
    if (!reviewerSecret) throw new Error("Missing tunnelReviewerSecret / KONTROL_ACP_REVIEWER_SECRET for --role reviewer.");
    headers["x-kontrol-reviewer-token"] = reviewerSecret;
  }

  const beforeMs = Date.now() - 1000;
  const client = new Client({ name: "kontrol-webui-catalog-check", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers } });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    const listedTools = (listed.tools ?? []) as Array<{ name: string; inputSchema?: Record<string, unknown>; outputSchema?: Record<string, unknown> }>;
    const activeGen = resolveActiveGeneration({ stateDir: env.KONTROL_STATE_DIR?.trim() || undefined, env });

    let observed: {
      authenticatedRole?: string;
      authenticationSource?: string;
      authenticatedPrincipalId?: string;
      connectorIdentity?: string;
      webuiProvider?: string;
    } | undefined;
    const probeHeaders = buildLoopbackProbeHeaders(files, env);
    if (probeHeaders) {
      try {
        const readyzRes = await fetch(`http://${localHost}:${port}/internal/webui-readyz`, {
          headers: probeHeaders,
          signal: AbortSignal.timeout(2000),
        });
        if (readyzRes.status !== 401 && readyzRes.status !== 403) {
          const json = await readyzRes.json() as {
            recentDiscoveryDiagnostics?: Array<{
              observedAt?: string;
              authenticationSource?: string;
              authenticatedRole?: string;
              authenticatedPrincipalId?: string;
              connectorIdentity?: string;
              webuiProvider?: string;
              catalogSha256?: string;
            }>;
          };
          const diagnostics = Array.isArray(json.recentDiscoveryDiagnostics) ? json.recentDiscoveryDiagnostics : [];
          const candidateReport = evaluateCatalogCompatibility({
            buildId: activeGen?.buildId ?? env.KONTROL_CLI_RESOLVED_BUILD_ID ?? "unknown",
            toolSurfaceVersion: readMcpToolSurface().version,
            requestedRole: role,
            ingress,
            targetUrl: mcpUrl,
            tools: listedTools,
          });
          for (let i = diagnostics.length - 1; i >= 0; i--) {
            const entry = diagnostics[i];
            if (!entry) continue;
            const entryMs = entry.observedAt ? Date.parse(entry.observedAt) : 0;
            if (entryMs < beforeMs) continue;
            if (isLocalDirect && candidateReport.catalogSha256 && entry.catalogSha256 !== candidateReport.catalogSha256) {
              continue;
            }
            observed = {
              authenticatedRole: entry.authenticatedRole,
              authenticationSource: entry.authenticationSource,
              authenticatedPrincipalId: entry.authenticatedPrincipalId,
              connectorIdentity: entry.connectorIdentity,
              webuiProvider: entry.webuiProvider,
            };
            break;
          }
        }
      } catch {
        // Leave observed fields undefined when server-side identity cannot be positively observed.
      }
    }

    const toolNamePrefix = readCliFlag(args, "--tool-prefix")?.trim() || undefined;
    return evaluateCatalogCompatibility({
      buildId: activeGen?.buildId ?? env.KONTROL_CLI_RESOLVED_BUILD_ID ?? "unknown",
      toolSurfaceVersion: readMcpToolSurface().version,
      requestedRole: role,
      observedAuthenticatedRole: observed?.authenticatedRole,
      observedAuthSource: observed?.authenticationSource,
      observedPrincipalId: observed?.authenticatedPrincipalId,
      observedConnectorIdentity: observed?.connectorIdentity,
      observedProvider: observed?.webuiProvider,
      ingress,
      targetUrl: mcpUrl,
      ...(toolNamePrefix ? { toolNamePrefix } : {}),
      tools: listedTools,
    });
  } finally {
    await client.close().catch(() => undefined);
  }
}
