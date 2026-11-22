import type { AgentInfo, PersistentAcpDispatchAttempt, PersistentAcpRun } from "../acp-registry.js";
import { verifyExecutionIdentity } from "../review-thread/worker-execution-identity.js";
import type { BridgeConfig } from "./context.js";

export type BoundExecutionTargetFailureReason =
  | "run_not_found"
  | "attempt_not_found"
  | "attempt_not_accepted"
  | "handoff_uncommitted"
  | "agent_identity_unavailable"
  | "handoff_agent_mismatch"
  | "execution_identity_mismatch";

export type BoundExecutionTargetResult =
  | { ok: true; agent: AgentInfo; attempt: PersistentAcpDispatchAttempt; run: PersistentAcpRun }
  | { ok: false; reason: BoundExecutionTargetFailureReason; detail: string; expectedAgentId?: string };

/**
 * Resolve the exact live ACP endpoint bound to a logical run / dispatch attempt
 * by durable `agentId` — NEVER by display `agentName`.
 *
 * Shared by reply-dispatcher, ordinary review continuations, and cancellation
 * so a same-name replacement adapter can never hijack an existing work session.
 */
export function resolveBoundExecutionTarget(input: {
  config: Pick<BridgeConfig, "agentRegistry" | "eventStore">;
  runId: string;
  workSessionId?: string;
  expectedDispatchKey?: string;
  expectedAgentId?: string;
  expectedExecutionIdentitySha256?: string;
  enforceCommittedHandoff?: boolean;
}): BoundExecutionTargetResult {
  const { config, runId, workSessionId, expectedDispatchKey, expectedAgentId, expectedExecutionIdentitySha256 } = input;
  const run = config.agentRegistry.getRun?.(runId)
    ?? (workSessionId ? config.agentRegistry.getRunByWorkSessionId?.(workSessionId) : undefined);
  if (!run || (workSessionId && run.workSessionId !== workSessionId)) {
    return { ok: false, reason: "run_not_found", detail: `ACP run ${runId} not found for work session ${workSessionId ?? "any"}.` };
  }

  const attempt = expectedDispatchKey
    ? config.agentRegistry.getDispatchAttemptByIdempotencyKey?.(expectedDispatchKey)
    : config.agentRegistry.getLatestDispatchAttemptForRun?.(runId);
  if (!attempt || attempt.runId !== runId) {
    return {
      ok: false,
      reason: "attempt_not_found",
      detail: `No dispatch attempt found for run ${runId}${expectedDispatchKey ? ` (key ${expectedDispatchKey})` : ""}.`,
    };
  }
  if (attempt.status !== "accepted") {
    return {
      ok: false,
      reason: "attempt_not_accepted",
      detail: `Dispatch attempt ${attempt.dispatchIdempotencyKey} is ${attempt.status}, not accepted.`,
      expectedAgentId: attempt.agentId ?? expectedAgentId,
    };
  }

  const targetAgentId = expectedAgentId ?? attempt.agentId ?? run.agentId;
  if (!targetAgentId) {
    return {
      ok: false,
      reason: "agent_identity_unavailable",
      detail: `Dispatch attempt ${attempt.dispatchIdempotencyKey} has no bound agentId; explicit handoff required.`,
    };
  }
  if (expectedAgentId && attempt.agentId && attempt.agentId !== expectedAgentId) {
    return {
      ok: false,
      reason: "agent_identity_unavailable",
      detail: `Expected producer agent ${expectedAgentId}, but attempt ${attempt.dispatchIdempotencyKey} belongs to ${attempt.agentId}.`,
      expectedAgentId,
    };
  }
  if (expectedExecutionIdentitySha256) {
    const verified = verifyExecutionIdentity(attempt);
    if (!verified.ok) {
      return {
        ok: false,
        reason: "execution_identity_mismatch",
        detail: `Expected execution identity ${expectedExecutionIdentitySha256}, but attempt identity failed verification (${verified.reason}).`,
        expectedAgentId: targetAgentId,
      };
    }
    if (verified.identitySha256 !== expectedExecutionIdentitySha256) {
      return {
        ok: false,
        reason: "execution_identity_mismatch",
        detail: `Attempt execution identity ${verified.identitySha256} does not match expected ${expectedExecutionIdentitySha256}.`,
        expectedAgentId: targetAgentId,
      };
    }
  }

  let handoffToAgent: string | undefined;
  if (input.enforceCommittedHandoff && workSessionId) {
    const sessionEvents = config.eventStore.getEventsForSession(workSessionId);
    const handoff = sessionEvents.filter((event) => event.type === "session.handoff"
      && (event.payload as Record<string, unknown>).runId === runId).at(-1);
    if (handoff) {
      const payload = handoff.payload as Record<string, unknown>;
      const transferId = payload.transferId;
      if (typeof transferId !== "string") {
        return { ok: false, reason: "handoff_uncommitted", detail: "Handoff event is missing transferId.", expectedAgentId: targetAgentId };
      }
      const currentState = sessionEvents.filter((event) => event.type === "session.handoff.state"
        && (event.payload as Record<string, unknown>).transferId === transferId).at(-1)?.payload as Record<string, unknown> | undefined;
      if (currentState?.state !== "committed") {
        return { ok: false, reason: "handoff_uncommitted", detail: `Handoff ${transferId} is not committed.`, expectedAgentId: targetAgentId };
      }
      if (typeof payload.toAgent === "string") handoffToAgent = payload.toAgent;
    }
  }

  const agent = config.agentRegistry.listAlive().find((candidate) => candidate.id === targetAgentId);
  if (!agent) {
    return {
      ok: false,
      reason: "agent_identity_unavailable",
      detail: `Original worker unavailable (expected agentId ${targetAgentId}); explicit handoff required.`,
      expectedAgentId: targetAgentId,
    };
  }
  if (handoffToAgent && agent.name !== handoffToAgent) {
    return {
      ok: false,
      reason: "handoff_agent_mismatch",
      detail: `Committed handoff target ${handoffToAgent} does not match live agent ${agent.name} (${agent.id}).`,
      expectedAgentId: targetAgentId,
    };
  }
  return { ok: true, agent, attempt, run };
}
