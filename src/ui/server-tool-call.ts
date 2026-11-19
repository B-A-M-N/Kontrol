/**
 * Checked server-tool invocation: one deterministic reconnect-and-retry on
 * transient transport failure, with per-tool retry classes and the
 * AmbiguousMutationError contract for lost mutation responses. Extracted
 * verbatim from ui/workspace-app.tsx (P1.4); the module `app` cell became an
 * explicit host binding installed at boot.
 */
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { ToolResultCard } from "./card-types.js";
import { classifyMcpFailure, isMcpReconnectFailure } from "./mcp-failure.js";

type ServerToolRequest = Parameters<App["callServerTool"]>[0];

export class AmbiguousMutationError extends Error {
  readonly operation: string;

  constructor(operation: string, cause?: unknown) {
    super(`The ${operation} mutation may have committed, but its response was lost. Refresh authoritative state before retrying.`);
    this.name = "AmbiguousMutationError";
    this.operation = operation;
    if (cause !== undefined) this.cause = cause;
  }
}

type ServerToolRetryMode = "safe" | "reconcile" | "never";
interface ServerToolCallOptions { retry?: ServerToolRetryMode }

const SAFE_RETRY_TOOLS = new Set([
  "get_workspace_session_surface",
  "list_pending_approvals",
  "report_approval_presentation",
  "acknowledge_approval_presentation",
  "get_work_session_snapshot",
  "get_review_submission",
  "inspect_supervised_work",
  "await_workspace_events",
  // Read-only cursor poll: retrying the same afterCursor returns the same
  // retained bytes, so a dropped response is safely retried, never ambiguous.
  "observe_agent_pty",
]);

const RECONCILE_ONLY_TOOLS = new Set([
  "resolve_agent_message",
  "redrive_supervisor_run",
  "run_mission_verification",
  "continue_supervised_work",
  "submit_to_coding_agent",
  "pause_supervisor_run",
  "resume_supervisor_run",
  "provide_review_feedback",
  "approve_supervised_work",
  "provide_policy_approval",
  // A revocation may have committed before its response was lost: the
  // reviewer must refresh authoritative grants, never blind-retry.
  "revoke_policy_grant",
]);

const NEVER_RETRY_TOOLS = new Set([
  "cancel_work_session",
]);

function retryModeForServerTool(name: string, explicit?: ServerToolRetryMode): ServerToolRetryMode {
  if (explicit) return explicit;
  if (SAFE_RETRY_TOOLS.has(name)) return "safe";
  if (RECONCILE_ONLY_TOOLS.has(name)) return "reconcile";
  if (NEVER_RETRY_TOOLS.has(name)) return "never";
  return "never";
}

export interface ServerToolHost {
  getApp(): App | null;
  reconnect(reason: unknown): Promise<void>;
}

/**
 * Single result-normalization choke point: every successful transport
 * delivery converges here so a server-rejected read (`isError: true`)
 * becomes an McpToolError on every path — direct, replacement-App, and
 * reconnected — instead of resolving as an apparent success whose missing
 * structured content a consumer could misread as an empty result.
 */
export function requireSuccessfulResult(result: CallToolResult): CallToolResult {
  if (!result.isError) return result;
  const message = result.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  const error = new Error(message || "The server rejected the tool call.");
  error.name = "McpToolError";
  throw error;
}

let host: ServerToolHost = { getApp: () => null, reconnect: async () => undefined };

export function setServerToolHost(next: ServerToolHost): void {
  host = next;
}

export async function callServerToolChecked(request: ServerToolRequest, options: ServerToolCallOptions = {}): Promise<CallToolResult> {
  const app = host.getApp();
  if (!app) throw new Error("The MCP host connection is unavailable.");
  let result: CallToolResult;
  try {
    result = await app.callServerTool(request);
  } catch (transportError) {
    const failure = classifyMcpFailure(transportError);
    const retryMode = retryModeForServerTool(String(request.name), options.retry);
    if (failure === "ambiguous_completion" && retryMode !== "safe") {
      throw new AmbiguousMutationError(String(request.name), transportError);
    }
    if (!isMcpReconnectFailure(failure)) throw transportError;
    if (host.getApp() !== app) {
      const replacement = host.getApp();
      if (retryMode === "safe" && replacement) return requireSuccessfulResult(await replacement.callServerTool(request));
      throw new AmbiguousMutationError(String(request.name), transportError);
    }
    try {
      await host.reconnect({ failure, cause: transportError });
    } catch (reconnectError) {
      if (retryMode !== "safe") throw new AmbiguousMutationError(String(request.name), reconnectError);
      throw reconnectError;
    }
    const reconnectedApp = host.getApp();
    if (!reconnectedApp) {
      if (retryMode !== "safe") throw new AmbiguousMutationError(String(request.name), transportError);
      throw transportError;
    }
    if (retryMode !== "safe") {
      throw new AmbiguousMutationError(String(request.name), transportError);
    }
    result = await reconnectedApp.callServerTool(request);
  }
  return requireSuccessfulResult(result);
}

export function cardFromMeta(result: CallToolResult): Partial<ToolResultCard> | undefined {
  const meta = result._meta as Record<string, unknown> | undefined;
  const metaCard = meta?.card;
  return metaCard && typeof metaCard === "object" ? metaCard : undefined;
}

export function getStructuredContent<T>(result: CallToolResult): T | undefined {
  return result.structuredContent as T | undefined;
}
