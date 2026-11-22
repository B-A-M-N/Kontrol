/**
 * WorkSessionHandoffService — owns ACP worker reassignment.
 *
 * Transport-free: MCP handlers and the (future) supervisor both call
 * requestHandoff(). Authorization of the caller stays with the adapter.
 */
import { randomUUID } from "node:crypto";
import { selectHealthyAgent } from "../acp-gateway.js";
import type { AgentInfo, AgentRegistryManager } from "../acp-registry.js";
import type { ContinuationManager } from "../continuation.js";
import type { EventStore } from "../event-log.js";
import type { MissionLedger } from "../mission-ledger.js";
import { TERMINAL_STATUSES } from "../review-workflow.js";
import type { WorkSessionManager } from "../work-sessions.js";
import { buildContextTransferPacket } from "./context-transfer.js";
import type { WorkSessionHandoffRequest, WorkSessionHandoffResult } from "./types.js";

export interface WorkSessionHandoffDeps {
  workSessions: Pick<WorkSessionManager, "get" | "getLatestSubmission" | "getLatestFeedback">;
  agentRegistry: Pick<AgentRegistryManager, "listAlive" | "get" | "getRunByWorkSessionId" | "getLatestDispatchAttemptForRun">;
  eventStore: Pick<EventStore, "appendEvent" | "getLatestEventForSession">;
  continuationManager?: Pick<ContinuationManager, "listForSession">;
  missionLedger?: Pick<MissionLedger, "getPacket" | "setWorkOrderPreferredAgent">;
  adapterSecret?: string;
}

export interface PreparedWorkSessionHandoff {
  sessionId: string;
  runId: string;
  fromAgent?: string;
  fromAgentId?: string;
  toAgent: string;
  toAgentId: string;
  destinationAgent: AgentInfo;
  reason?: string;
  idempotencyKey?: string;
  status: "requested" | "unchanged";
  replayed?: boolean;
  existingTransferId?: string;
}

export interface WorkSessionHandoffService {
  requestHandoff(request: WorkSessionHandoffRequest): Promise<WorkSessionHandoffResult>;
}

export async function prepareWorkSessionHandoff(
  deps: WorkSessionHandoffDeps,
  request: WorkSessionHandoffRequest,
): Promise<{ ok: true; prepared: PreparedWorkSessionHandoff } | Extract<WorkSessionHandoffResult, { ok: false }>> {
  const fail = (code: Extract<WorkSessionHandoffResult, { ok: false }>["code"], message: string): Extract<WorkSessionHandoffResult, { ok: false }> =>
    ({ ok: false, code, message });

  const { sessionId, reason, idempotencyKey } = request;
  const session = deps.workSessions.get(sessionId);
  if (!session) return fail("session_not_found", "Session not found.");
  if (session.status === "cancelling") {
    return fail("session_cancelling", "Session is cancelling; wait for worker shutdown before handing it off.");
  }
  if (TERMINAL_STATUSES.has(session.status)) {
    return fail("session_terminal", `Session is ${session.status}; cannot hand off a terminal session.`);
  }
  if (!request.toAgent && !request.toAgentId) {
    return fail("destination_required", "A destination agent name or ID is required.");
  }

  const run = deps.agentRegistry.getRunByWorkSessionId(sessionId);
  if (!run) return fail("no_correlated_run", "No correlated run to reassign for this session.");

  // A retried logical handoff returns the original transfer: no second
  // event, transfer ID, or destination attempt.
  if (idempotencyKey) {
    const prior = deps.eventStore.getLatestEventForSession(sessionId, "session.handoff", {
      field: "idempotencyKey", value: idempotencyKey,
    });
    if (prior) {
      const p = prior.payload as Record<string, unknown>;
      const toAgentId = typeof p.toAgentId === "string" ? p.toAgentId : "";
      const toAgent = String(p.toAgent ?? "");
      return {
        ok: true,
        prepared: {
          sessionId,
          runId: run.runId,
          fromAgent: typeof p.fromAgent === "string" ? p.fromAgent : undefined,
          fromAgentId: typeof p.fromAgentId === "string" ? p.fromAgentId : undefined,
          toAgent,
          toAgentId,
          destinationAgent: { id: toAgentId, name: toAgent } as AgentInfo,
          reason,
          idempotencyKey,
          status: "requested",
          replayed: true,
          existingTransferId: typeof p.transferId === "string" ? p.transferId : undefined,
        },
      };
    }
  }

  // If the current review round's continuation has already been claimed,
  // delivered, or dispatched before this standalone handoff arrived, refuse
  // with `handoff_too_late` rather than writing a `requested` transfer that
  // can never govern that continuation.
  if (session.status !== "awaiting_review" && deps.continuationManager) {
    const continuations = deps.continuationManager.listForSession(sessionId);
    const latestCont = continuations[continuations.length - 1];
    if (latestCont && latestCont.status !== "pending") {
      return fail(
        "handoff_too_late",
        `Cannot hand off session ${sessionId}: continuation ${latestCont.id} for review epoch ${latestCont.reviewEpoch} has already advanced to ${latestCont.status}. Pass handoff directly inside provide_review_feedback(changes_requested) for atomic reassignment.`,
      );
    }
  }

  const alive = deps.agentRegistry.listAlive();
  const peers = request.toAgentId ? alive.filter((a) => a.id === request.toAgentId) : alive;
  const selection = await selectHealthyAgent(peers, {
    name: request.toAgentId ? undefined : request.toAgent,
    role: "agent",
    adapterSecret: deps.adapterSecret,
  });
  const destLabel = request.toAgentId ?? request.toAgent ?? "";
  if (!selection.agent) {
    return fail("destination_unavailable", `No healthy agent ${request.toAgentId ? "with ID " : "named "}${destLabel} (role=agent) is registered.`);
  }
  const toAgent = selection.agent.name;
  const latestAttempt = deps.agentRegistry.getLatestDispatchAttemptForRun(run.runId);
  const currentAgentId = latestAttempt?.agentId ?? run.agentId;
  const fromAgent = (currentAgentId ? deps.agentRegistry.get(currentAgentId)?.name : undefined) ?? run.agentName;
  if (currentAgentId ? currentAgentId === selection.agent.id : fromAgent === toAgent) {
    return {
      ok: true,
      prepared: {
        sessionId,
        runId: run.runId,
        fromAgent,
        fromAgentId: currentAgentId,
        toAgent,
        toAgentId: selection.agent.id,
        destinationAgent: selection.agent,
        reason,
        idempotencyKey,
        status: "unchanged",
      },
    };
  }

  const latestRequest = deps.eventStore.getLatestEventForSession(sessionId, "session.handoff");
  const latestState = deps.eventStore.getLatestEventForSession(sessionId, "session.handoff.state");
  const requestTransferId = (latestRequest?.payload as Record<string, unknown> | undefined)?.transferId;
  const stateTransferId = (latestState?.payload as Record<string, unknown> | undefined)?.transferId;
  const UNRESOLVED_TRANSFER_STATES = new Set(["requested", "quiescing_source", "destination_ready", "reconciliation_required"]);
  const effectiveState = latestRequest
    ? (stateTransferId === requestTransferId
      ? (latestState?.payload as Record<string, unknown> | undefined)?.state
      : "requested")
    : undefined;
  if (typeof effectiveState === "string" && UNRESOLVED_TRANSFER_STATES.has(effectiveState)) {
    return fail(
      "handoff_in_progress",
      `A handoff is already in progress (state: ${effectiveState}). Wait for it to settle before requesting another.`,
    );
  }

  return {
    ok: true,
    prepared: {
      sessionId,
      runId: run.runId,
      fromAgent,
      fromAgentId: currentAgentId,
      toAgent,
      toAgentId: selection.agent.id,
      destinationAgent: selection.agent,
      reason,
      idempotencyKey,
      status: "requested",
    },
  };
}

export function commitPreparedWorkSessionHandoff(
  deps: WorkSessionHandoffDeps,
  prepared: PreparedWorkSessionHandoff,
  appendEvent: (event: Parameters<EventStore["appendEvent"]>[0]) => unknown = (e) => deps.eventStore.appendEvent(e),
): Extract<WorkSessionHandoffResult, { ok: true }> {
  if (prepared.replayed) {
    return {
      ok: true,
      sessionId: prepared.sessionId,
      replayed: true,
      status: "requested",
      fromAgent: prepared.fromAgent,
      toAgent: prepared.toAgent,
      toAgentId: prepared.toAgentId || undefined,
      transferId: prepared.existingTransferId,
    };
  }
  if (prepared.status === "unchanged") {
    return {
      ok: true,
      sessionId: prepared.sessionId,
      fromAgent: prepared.fromAgent,
      toAgent: prepared.toAgent,
      toAgentId: prepared.toAgentId,
      status: "unchanged",
    };
  }
  const session = deps.workSessions.get(prepared.sessionId);
  const run = deps.agentRegistry.getRunByWorkSessionId(prepared.sessionId);
  if (!session || !run) {
    throw new Error(`Cannot commit handoff for session ${prepared.sessionId}: session or run disappeared.`);
  }
  const transferId = randomUUID();
  const { packet, sha256 } = buildContextTransferPacket({
    transferId,
    sessionId: prepared.sessionId,
    sessionTitle: session.title,
    run,
    workSessions: deps.workSessions,
    missionLedger: deps.missionLedger,
    reason: prepared.reason,
  });
  appendEvent({
    type: "session.handoff",
    sessionId: prepared.sessionId,
    payload: {
      transferId,
      runId: run.runId,
      fromAgent: prepared.fromAgent,
      fromAgentId: prepared.fromAgentId,
      toAgent: prepared.toAgent,
      toAgentId: prepared.toAgentId,
      reason: prepared.reason,
      state: "requested",
      ...(prepared.idempotencyKey ? { idempotencyKey: prepared.idempotencyKey } : {}),
      contextTransferPacket: packet,
      contextTransferSha256: sha256,
    },
  });
  appendEvent({
    type: "session.handoff.state",
    sessionId: prepared.sessionId,
    payload: { transferId, runId: run.runId, fromAgent: prepared.fromAgent, toAgent: prepared.toAgent, state: "requested" },
  });
  deps.missionLedger?.setWorkOrderPreferredAgent(prepared.sessionId, prepared.toAgent);
  return {
    ok: true,
    sessionId: prepared.sessionId,
    fromAgent: prepared.fromAgent,
    toAgent: prepared.toAgent,
    toAgentId: prepared.toAgentId,
    status: "requested",
    transferId,
  };
}

export function createWorkSessionHandoffService(deps: WorkSessionHandoffDeps): WorkSessionHandoffService {
  return {
    async requestHandoff(request) {
      const prep = await prepareWorkSessionHandoff(deps, request);
      if (!prep.ok) return prep;
      return commitPreparedWorkSessionHandoff(deps, prep.prepared);
    },
  };
}
