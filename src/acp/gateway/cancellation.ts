/**
 * Shared Gateway types and remote ACP run cancellation.
 */
import type { AgentRegistryManager, PersistentAcpRun } from "../../acp-registry.js";
import type { EventStore } from "../../event-log.js";
import type { WorkSessionManager } from "../../work-sessions.js";
import type { WorkspaceRegistry } from "../../workspaces.js";
import { authHeadersForAgent } from "./endpoint-policy.js";
import type { ReadOnlyExecutionReceipt } from "./peer-client.js";

export interface GatewayConfig {
  agentRegistry: AgentRegistryManager;
  workspaces: WorkspaceRegistry;
  workSessions: WorkSessionManager;
  adapterSecret?: string;
  readOnlyExecutionNetworkPolicy?: "disabled" | "host";
  eventStore?: EventStore;
}

export interface AcceptedDispatchIdentity {
  runId: string;
  attemptNumber: number;
  dispatchIdempotencyKey: string;
  agentId: string;
  remoteRunId: string;
  executionIdentitySha256?: string;
}

export interface AgentCallResult {
  runId: string;
  remoteRunId?: string;
  attemptNumber: number;
  dispatchIdempotencyKey?: string;
  agentId?: string;
  executionIdentitySha256?: string;
  acceptedDispatchIdentity?: AcceptedDispatchIdentity;
  agentName: string;
  status: string;
  output: string;
  error?: string;
  sessionId?: string;
  workSessionId?: string;
  executionReceipt?: ReadOnlyExecutionReceipt;
}

export interface AgentCancelResult {
  acknowledged: boolean;
  status?: number;
  error?: string;
}

export async function cancelRemoteRunById(
  agentUrl: string,
  sharedSecret: string | undefined,
  remoteRunId: string,
): Promise<AgentCancelResult> {
  const baseUrl = agentUrl.replace(/\/+$/, "");
  try {
    const response = await fetch(`${baseUrl}/runs/${encodeURIComponent(remoteRunId)}/cancel`, {
      method: "POST",
      headers: authHeadersForAgent(agentUrl, sharedSecret),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      return { acknowledged: false, status: response.status, error: text.slice(0, 500) || `HTTP ${response.status}` };
    }
    return { acknowledged: true, status: response.status };
  } catch (error) {
    return { acknowledged: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function cancelRemoteRun(
  config: GatewayConfig,
  run: PersistentAcpRun,
): Promise<AgentCancelResult> {
  const latestAttempt = config.agentRegistry.getLatestDispatchAttemptForRun?.(run.runId);
  if (latestAttempt) {
    if (!latestAttempt.agentId || !latestAttempt.remoteRunId) {
      return {
        acknowledged: false,
        error: `cancellation_reconciliation_required: latest attempt ${latestAttempt.dispatchIdempotencyKey} lacks both agentId and remoteRunId`,
      };
    }
    const exactAgent = config.agentRegistry.listAlive().find((candidate) => candidate.id === latestAttempt.agentId);
    if (!exactAgent) {
      return {
        acknowledged: false,
        error: `cancellation_target_unavailable: exact agent identity ${latestAttempt.agentId} is no longer registered`,
      };
    }
    return cancelRemoteRunById(exactAgent.url, config.adapterSecret, latestAttempt.remoteRunId);
  }
  if (!run.remoteRunId) {
    return { acknowledged: false, error: "Run has no remoteRunId" };
  }
  if (run.agentId) {
    const exactAgent = config.agentRegistry.listAlive().find((candidate) => candidate.id === run.agentId);
    if (!exactAgent) {
      return {
        acknowledged: false,
        error: `cancellation_target_unavailable: exact agent identity ${run.agentId} is no longer registered`,
      };
    }
    return cancelRemoteRunById(exactAgent.url, config.adapterSecret, run.remoteRunId);
  }
  return {
    acknowledged: false,
    error: `cancellation_legacy_identity_unbound: legacy run ${run.runId} lacks durable agentId; operator reconciliation required`,
  };
}
