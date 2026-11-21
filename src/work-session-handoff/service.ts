/**
 * WorkSessionHandoffService — owns ACP worker reassignment.
 *
 * Transport-free: MCP handlers and the (future) supervisor both call
 * requestHandoff(). Authorization of the caller stays with the adapter.
 */
import { randomUUID } from "node:crypto";
import { selectHealthyAgent } from "../acp-gateway.js";
import type { AgentRegistryManager } from "../acp-registry.js";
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
  missionLedger?: Pick<MissionLedger, "getPacket" | "setWorkOrderPreferredAgent">;
  adapterSecret?: string;
}

export interface WorkSessionHandoffService {
  requestHandoff(request: WorkSessionHandoffRequest): Promise<WorkSessionHandoffResult>;
}

export function createWorkSessionHandoffService(deps: WorkSessionHandoffDeps): WorkSessionHandoffService {
  const fail = (code: Extract<WorkSessionHandoffResult, { ok: false }>["code"], message: string): WorkSessionHandoffResult =>
    ({ ok: false, code, message });

  return {
    async requestHandoff(request) {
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

      // A retried logical handoff returns the original transfer: no second
      // event, transfer ID, or destination attempt.
      if (idempotencyKey) {
        const prior = deps.eventStore.getLatestEventForSession(sessionId, "session.handoff", {
          field: "idempotencyKey", value: idempotencyKey,
        });
        if (prior) {
          const p = prior.payload as Record<string, unknown>;
          return {
            ok: true, sessionId, replayed: true, status: "requested",
            fromAgent: typeof p.fromAgent === "string" ? p.fromAgent : undefined,
            toAgent: String(p.toAgent ?? ""),
            toAgentId: typeof p.toAgentId === "string" ? p.toAgentId : undefined,
            transferId: typeof p.transferId === "string" ? p.transferId : undefined,
          };
        }
      }

      // The target must be a real, registered, healthy agent; otherwise the
      // next resume would fail with "no healthy agent" and strand the session.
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

      const run = deps.agentRegistry.getRunByWorkSessionId(sessionId);
      if (!run) return fail("no_correlated_run", "No correlated run to reassign for this session.");
      const latestAttempt = deps.agentRegistry.getLatestDispatchAttemptForRun(run.runId);
      const currentAgentId = latestAttempt?.agentId ?? run.agentId;
      const fromAgent = (currentAgentId ? deps.agentRegistry.get(currentAgentId)?.name : undefined) ?? run.agentName;
      // Agent names are routing labels, not execution identities. A re-registered
      // adapter can reuse a name with a new durable ID; that is a new destination.
      if (currentAgentId ? currentAgentId === selection.agent.id : fromAgent === toAgent) {
        return { ok: true, sessionId, fromAgent, toAgent, toAgentId: selection.agent.id, status: "unchanged" };
      }

      // Fence unresolved operator decisions BEFORE creating a new transfer.
      // Continuation machinery converges on the latest durable handoff, but
      // silently replacing an in-flight transfer is not a clean human-control
      // contract: the reviewer may still be acting on the prior destination.
      // A no-op "unchanged" request above creates no transfer and is allowed.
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

      const transferId = randomUUID();
      const { packet, sha256 } = buildContextTransferPacket({
        transferId, sessionId, sessionTitle: session.title, run,
        workSessions: deps.workSessions, missionLedger: deps.missionLedger, reason,
      });
      deps.eventStore.appendEvent({
        type: "session.handoff",
        sessionId,
        payload: {
          transferId,
          runId: run.runId,
          fromAgent,
          // The current executor is the source; the logical run's agentId stays the origin.
          fromAgentId: currentAgentId,
          toAgent,
          toAgentId: selection.agent.id,
          reason,
          state: "requested",
          ...(idempotencyKey ? { idempotencyKey } : {}),
          contextTransferPacket: packet,
          contextTransferSha256: sha256,
        },
      });
      deps.eventStore.appendEvent({
        type: "session.handoff.state",
        sessionId,
        payload: { transferId, runId: run.runId, fromAgent, toAgent, state: "requested" },
      });
      // The durable event is the routing authority; the logical run is untouched.
      deps.missionLedger?.setWorkOrderPreferredAgent(sessionId, toAgent);
      return { ok: true, sessionId, fromAgent, toAgent, toAgentId: selection.agent.id, status: "requested", transferId };
    },
  };
}
