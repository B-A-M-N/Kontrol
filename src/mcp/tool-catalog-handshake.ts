import { createHash } from "node:crypto";
import { z } from "zod/v4";
import { CANONICAL_WEBUI_PROTOCOL_TOOL_NAMES } from "./protocol-contract-registry.js";

export const TOOL_CATALOG_ACK_METHOD = "notifications/experimental/kontrol/tool-catalog-accepted";
export const TOOL_CATALOG_ACK_CAPABILITY = "kontrol.dev/tool-catalog-ack-v1";

export type WebUiToolSurfaceAssurance =
  | "qualified"
  | "discovered_current"
  | "incompatible"
  | "unknown";

export interface ToolCatalogFingerprint {
  sha256: string;
  toolCount: number;
}

export type ToolCatalogHandshakeRejectionReason =
  | "tools_list_not_observed"
  | "client_capability_missing"
  | "server_version_mismatch"
  | "host_catalog_fingerprint_mismatch"
  | "host_catalog_tool_count_mismatch";

export function evaluateToolCatalogAcknowledgement(input: {
  expected?: ToolCatalogFingerprint;
  received: Pick<ToolCatalogAcceptedNotification["params"], "serverVersion" | "hostCatalogSha256" | "hostToolCount">;
  authoritativeServerVersion: string;
  clientSupportsExtension: boolean;
}): { status: "accepted" | "rejected"; reason?: ToolCatalogHandshakeRejectionReason } {
  const { expected, received } = input;
  const reason: ToolCatalogHandshakeRejectionReason | undefined = !expected
    ? "tools_list_not_observed"
    : !input.clientSupportsExtension
      ? "client_capability_missing"
      : received.serverVersion !== input.authoritativeServerVersion
        ? "server_version_mismatch"
        : received.hostCatalogSha256 !== expected.sha256
          ? "host_catalog_fingerprint_mismatch"
          : received.hostToolCount !== expected.toolCount
            ? "host_catalog_tool_count_mismatch"
            : undefined;
  return reason ? { status: "rejected", reason } : { status: "accepted" };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Fingerprint the exact tools/list descriptor set using stable JSON object-key
 * ordering and name ordering. MCP clients implementing the catalog-ack-v1
 * extension must hash the callable tool catalog they actually registered.
 */
export function fingerprintToolCatalog(value: unknown): ToolCatalogFingerprint | undefined {
  if (!value || typeof value !== "object") return undefined;
  const tools = (value as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return undefined;
  const namedTools = tools.map((tool) => {
    if (!tool || typeof tool !== "object" || typeof (tool as { name?: unknown }).name !== "string") return undefined;
    return tool as Record<string, unknown>;
  });
  if (namedTools.some((tool) => !tool)) return undefined;
  const sortedTools = (namedTools as Array<Record<string, unknown>>).sort((a, b) =>
    String(a.name) < String(b.name) ? -1 : String(a.name) > String(b.name) ? 1 : 0);
  if (new Set(sortedTools.map((tool) => tool.name)).size !== sortedTools.length) return undefined;
  const sha256 = createHash("sha256").update(canonicalJson(sortedTools)).digest("hex");
  return { sha256, toolCount: sortedTools.length };
}

export const ToolCatalogAcceptedNotificationSchema = z.object({
  method: z.literal(TOOL_CATALOG_ACK_METHOD),
  params: z.object({
    contractVersion: z.literal(1),
    serverVersion: z.string().min(1).max(256),
    captureId: z.string().min(1).max(256).optional(),
    hostCatalogSha256: z.string().regex(/^[a-f0-9]{64}$/),
    hostToolCount: z.number().int().nonnegative(),
  }),
});

export type ToolCatalogAcceptedNotification = z.infer<typeof ToolCatalogAcceptedNotificationSchema>;

export const REQUIRED_ACP_WORKFLOW_ACTIONS = Object.freeze([
  "open_workspace",
  "discover_agents",
  "call_acp_agent",
  "submit_to_coding_agent",
  "get_work_result",
  "get_acp_run_output",
  "acknowledge_acp_run_output",
  "submit_for_review",
  "provide_review_feedback",
  "open_approval_center",
  "list_pending_approvals",
  "provide_policy_approval",
  "begin_supervised_work",
  "update_audit_coverage",
  "begin_direct_audit",
  "get_direct_audit_contract",
  "reattach_direct_audit",
  "complete_direct_audit",
]);

// P0: role-specific required-action sets. A reviewer connection must not be
// certified complete while reviewer-only actions are absent, and a worker
// connection must not be certified complete while worker-only actions are
// absent; the union alone can hide exactly the role's missing surface.
export const REQUIRED_REVIEWER_WORKFLOW_ACTIONS = Object.freeze([
  "open_workspace",
  "discover_agents",
  "submit_to_coding_agent",
  "get_work_result",
  "provide_review_feedback",
  "open_approval_center",
  "list_pending_approvals",
  "report_approval_presentation",
  "acknowledge_approval_presentation",
  "provide_policy_approval",
  "begin_supervised_work",
  "update_audit_coverage",
  "begin_direct_audit",
  "get_direct_audit_contract",
  "reattach_direct_audit",
  "complete_direct_audit",
]);

export const REQUIRED_WORKER_WORKFLOW_ACTIONS = Object.freeze([
  "open_workspace",
  "get_work_result",
  "get_acp_run_output",
  "acknowledge_acp_run_output",
  "submit_for_review",
  "update_audit_coverage",
]);

/**
 * Per-protocol required WebUI tool surfaces (P0-14 / P0-15).
 * Admin controls (pause/resume/redrive/configure_review_loop) are intentionally
 * excluded from automated model turn requirements.
 */
export const WEBUI_PROTOCOL_TOOL_REQUIREMENTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "kontrol.webui-supervisor-decision.v1": CANONICAL_WEBUI_PROTOCOL_TOOL_NAMES["kontrol.webui-supervisor-decision.v1"],
  "kontrol.webui-agent-message.v1": CANONICAL_WEBUI_PROTOCOL_TOOL_NAMES["kontrol.webui-agent-message.v1"],
  "kontrol.review-browser-prompt.v1": CANONICAL_WEBUI_PROTOCOL_TOOL_NAMES["kontrol.review-browser-prompt.v1"],
});

export interface CatalogActionManifestComparison {
  serverCatalogSha256?: string;
  serverToolCount: number;
  hostAckCatalogSha256?: string;
  hostAckToolCount: number;
  missingRequiredActions: string[];
  missingOptionalActions: string[];
  extraHostActions: string[];
  hostActionsAvailable: boolean;
}

export function compareCatalogActionManifest(
  serverTools: Array<{ name: string }>,
  hostTools: Array<{ name: string }>,
  requiredActions: readonly string[] = REQUIRED_ACP_WORKFLOW_ACTIONS,
): CatalogActionManifestComparison {
  const serverFp = fingerprintToolCatalog({ tools: serverTools });
  const hostFp = fingerprintToolCatalog({ tools: hostTools });
  const serverSet = new Set(serverTools.map((t) => t.name));
  const hostSet = new Set(hostTools.map((t) => t.name));
  const requiredSet = new Set(requiredActions);

  const missingRequiredActions = requiredActions.filter((name) => !hostSet.has(name));
  const missingOptionalActions = [...serverSet].filter((name) => !requiredSet.has(name) && !hostSet.has(name));
  const extraHostActions = [...hostSet].filter((name) => !serverSet.has(name));

  return {
    serverCatalogSha256: serverFp?.sha256,
    serverToolCount: serverTools.length,
    hostAckCatalogSha256: hostFp?.sha256,
    hostAckToolCount: hostTools.length,
    missingRequiredActions,
    missingOptionalActions,
    extraHostActions,
    hostActionsAvailable: missingRequiredActions.length === 0,
  };
}
