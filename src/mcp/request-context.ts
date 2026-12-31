/**
 * Per-request MCP context propagation. Extracted verbatim from
 * src/mcp/workspace-server.ts (P1.3).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { PolicyWaitContext, PolicyWaitOutcome } from "../policy-enforcement.js";

export interface McpRequestContext {
  signal: AbortSignal;
  mcpSessionId?: string;
  transportSessionId?: string;
  mcpRequestId?: string;
  conversationId?: string;
  conversationLabel?: string;
  principalId?: string;
  trustedOwnerContextId?: string;
  approvalCorrelationId?: string;
  /** K-REV-028A: server-verified credential-rotation fence for approval continuity. */
  continuityCredentialGeneration?: number;
  /** K-REV-028A: stable logical client identity (instance header) for continuity scoping. */
  stableClientId?: string;
  /** Corrective Review F: Per-request host-supplied origin proof headers (never leaked across requests). */
  presentedOriginId?: string;
  presentedOriginResumeToken?: string;
  onPolicyWaitStart?: (context: PolicyWaitContext) => void | Promise<void>;
  onPolicyWaitEnd?: (context: PolicyWaitContext & { outcome: PolicyWaitOutcome }) => void | Promise<void>;
}

export const mcpRequestContext = new AsyncLocalStorage<McpRequestContext>();

export function currentMcpRequestSignal(): AbortSignal | undefined {
  return mcpRequestContext.getStore()?.signal;
}

export function currentMcpRequestContext(): McpRequestContext | undefined {
  return mcpRequestContext.getStore();
}
