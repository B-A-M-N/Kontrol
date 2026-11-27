/**
 * WebUI-guarded supervisor coordinator (P0-9, P0-12, P0-13).
 *
 * Replaces paid direct-API calls with durable, non-blocking WebUI turns:
 *   1. Deterministic runs delegate straight to evaluateSupervisorMission() (zero WebUI wakes).
 *   2. WebUI-guarded runs check for a completed durable decision for the exact
 *      (run, revision, submission, reviewEpoch, snapshot, inputSha256).
 *   3. If no decision is committed yet:
 *      - Consult actual browser-message delivery state (`getSupervisorDecisionDeliveryState`).
 *      - Return `pendingSettlement: true` ONLY when a durable actionable WebUI
 *        delivery exists (queued/leased/prompt_accepted/generating/awaiting_settlement/uncertain).
 *      - If native_cdp route/thread/profile/message is unavailable or failed,
 *        record durable failure (`transport_unavailable`) and return `awaiting_human`
 *        (never strand the run in an infinite `evaluation_pending` wait).
 *      - Enqueue a delayed durable `supervisor.evaluation.watchdog` event so an
 *        unresponsive/prose-only WebUI model always terminates cleanly to `awaiting_human`.
 *   4. When the WebUI model calls `submit_supervisor_decision`, Kontrol emits
 *      `supervisor.webui_decision.committed` + wakes the supervisor for pass #2
 *      deterministic reconciliation.
 */
import type { AgentRegistryManager } from "../acp-registry.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type { MissionLedger } from "../mission-ledger.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { ReviewThreadStore } from "../review-thread/thread-store.js";
import type { ReviewerJobStore } from "../review-thread/reviewer-job-store.js";
import type { SupervisorRuns } from "../supervisor-runs.js";
import type { WorkSessionManager } from "../work-sessions.js";
import type { SupervisorModelDecisionStore } from "../supervisor-model/decision-store.js";
import { buildCloudSupervisorInput } from "../supervisor-model/packet.js";
import type { DatabaseHandle } from "../db/client.js";
import { createReviewerInvocationBroker } from "../reviewer-invocation/broker.js";
import { ReviewerInvocationStore } from "../reviewer-invocation/invocation-store.js";
import { createInvocationProtocolPacketReader } from "../reviewer-invocation/protocol-packet-reader.js";
import { deriveContextPolicyFromRouteMode, deriveInvocationMode } from "../reviewer-invocation/types.js";
import { reconcileCloudDecision } from "../supervisor-model/reconcile.js";
import type { EligibleAcpAgent } from "../supervisor-model/types.js";
import {
  createDeterministicDecisionEngine,
  type DeterministicDecisionEngineDeps,
  type SupervisorDecisionEngine,
} from "./decision-engine.js";
import type { SupervisorEvaluation, SupervisorSemanticPlan } from "./types.js";

const DEFAULT_WEBUI_DECISION_TIMEOUT_MS = 10 * 60_000;

export interface WebUiSupervisorCoordinatorDeps extends DeterministicDecisionEngineDeps {
  db?: DatabaseHandle;
  agentRegistry?: Pick<AgentRegistryManager, "listAlive">;
  /** P1.6: Optional dispatchability-probed agent provider matching normal ACP readiness. */
  listDispatchableAgents?: () => Promise<EligibleAcpAgent[]>;
  decisionStore?: SupervisorModelDecisionStore;
  reviewRoutes?: Pick<ReviewRouteStore, "getRouteBySession">;
  reviewThreads?: Pick<ReviewThreadStore, "getForRoute" | "queueSupervisorDecision">;
  reviewBrowserJobs?: Pick<ReviewerJobStore, "getSupervisorDecisionDeliveryState">;
  dispatchOutbox?: Pick<DispatchOutbox, "enqueue">;
  maxInputBytes?: number;
  /** Watchdog ceiling (ms) for an unresolved WebUI decision turn. */
  webUiTimeoutMs?: number;
}

export function createWebUiSupervisorCoordinator(deps: WebUiSupervisorCoordinatorDeps): SupervisorDecisionEngine {
  const deterministic = createDeterministicDecisionEngine(deps);
  const {
    missionLedger,
    workSessions,
    supervisorRuns,
    agentRegistry,
    decisionStore,
    reviewRoutes,
    reviewThreads,
    reviewBrowserJobs,
    dispatchOutbox,
  } = deps;
  const maxInputBytes = deps.maxInputBytes ?? 120_000;
  const webUiTimeoutMs = Math.max(50, deps.webUiTimeoutMs ?? DEFAULT_WEBUI_DECISION_TIMEOUT_MS);

  function computeWatchdogAvailableAt(deadlineAt?: string | null): string {
    const byTimeout = Date.now() + webUiTimeoutMs;
    const byDeadline = deadlineAt ? Date.parse(deadlineAt) : Number.POSITIVE_INFINITY;
    const targetMs = Number.isFinite(byDeadline) ? Math.min(byTimeout, byDeadline) : byTimeout;
    return new Date(Math.max(Date.now() + 10, targetMs)).toISOString();
  }

  return {
    getProgressSnapshot: (workSessionId, evaluation) => deterministic.getProgressSnapshot(workSessionId, evaluation),

    async evaluate(workSessionId): Promise<SupervisorEvaluation> {
      const run = supervisorRuns.getByWorkSession(workSessionId);
      // Never infer decisionMode from an environment variable; read persisted run state.
      if (!run || run.decisionMode !== "webui_guarded") {
        return deterministic.evaluate(workSessionId);
      }

      const deterministicEval = await deterministic.evaluate(workSessionId);
      if (!decisionStore) {
        return {
          decision: "awaiting_human",
          reasons: ["WebUI-guarded supervisor mode requires durable decision storage (fail-closed)."],
        };
      }

      const eligibleAgents: EligibleAcpAgent[] = deps.listDispatchableAgents
        ? await deps.listDispatchableAgents()
        : (agentRegistry?.listAlive() ?? [])
          .filter((agent) => agent.role === "agent")
          .map((agent) => ({
            id: agent.id,
            name: agent.name,
            capabilities: agent.capabilities ?? [],
          }));

      const built = buildCloudSupervisorInput({
        workSessionId,
        missionLedger,
        workSessions,
        supervisorRuns,
        eligibleAgents,
        maxInputBytes,
        provider: "webui",
        model: "webui-session",
      });

      const decisionRow = decisionStore.createOrGet({
        supervisorRunId: built.supervisorRunId,
        workSessionId,
        missionId: built.missionId,
        supervisorRevision: built.supervisorRevision,
        cycleNumber: built.cycleNumber,
        submissionId: built.submissionId,
        reviewEpoch: built.reviewEpoch,
        snapshotKind: built.snapshotKind,
        snapshotRef: built.snapshotRef,
        diffSha256: built.diffSha256,
        decisionMode: "webui_guarded",
        provider: "webui",
        endpointIdentity: "webui-mcp",
        model: "webui-session",
        promptSchemaVersion: built.input.promptSchemaVersion,
        inputSha256: built.input.inputSha256,
        canonicalInputJson: built.input.canonicalPayloadJson,
        logicalRequestKey: built.input.logicalRequestKey,
        inspectionComplete: built.input.inspectionComplete,
        inputTruncated: built.input.inputTruncated,
      });

      // Pass 1: decision not yet settled by the WebUI model -> verify or create
      // an actionable durable WebUI turn; fail closed if transport is unavailable.
      if (decisionRow.dispatchState !== "completed" || !decisionRow.normalizedDecision) {
        if (decisionRow.dispatchState === "failed") {
          return {
            decision: "awaiting_human",
            reasons: [
              `WebUI supervisor evaluation failed closed (${decisionRow.lastErrorCategory ?? "unknown"}): ${decisionRow.lastError ?? "no decision committed"}`,
            ],
          };
        }
        if (decisionRow.dispatchState === "superseded") {
          return {
            decision: "awaiting_human",
            reasons: [`WebUI supervisor decision ${decisionRow.id} was superseded before settlement.`],
          };
        }

        // P0-9: Couple decision state with actual browser-message/turn state.
        const deliveryState = reviewBrowserJobs?.getSupervisorDecisionDeliveryState?.(decisionRow.id) ?? "not_created";
        if (
          deliveryState === "queued"
          || deliveryState === "leased"
          || deliveryState === "prompt_accepted"
          || deliveryState === "generating"
          || deliveryState === "awaiting_settlement"
          || deliveryState === "uncertain"
        ) {
          return {
            decision: "awaiting_human",
            reasons: [],
            pendingSettlement: true,
            pendingDecisionId: decisionRow.id,
          };
        }
        if (deliveryState === "failed" || deliveryState === "settled_without_decision") {
          const reason = deliveryState === "settled_without_decision"
            ? "WebUI browser turn settled without committing a supervisor decision (invariant violation)."
            : "WebUI supervisor browser delivery failed before settlement.";
          decisionStore.recordFailed(decisionRow.id, {
            category: "transport_unavailable",
            error: reason,
          });
          return {
            decision: "awaiting_human",
            reasons: [`webui_delivery_failed: ${reason}`],
          };
        }

        // P0-12: Fail closed when no native_cdp route/thread/profile/message can be queued.
        const failNoDispatch = (code: string, detail: string): SupervisorEvaluation => {
          decisionStore.recordFailed(decisionRow.id, {
            category: "transport_unavailable",
            error: `${code}: ${detail}`,
          });
          return {
            decision: "awaiting_human",
            reasons: [`${code}: ${detail}`],
          };
        };

        if (!reviewRoutes || !dispatchOutbox) {
          return failNoDispatch("webui_transport_unavailable", "Review transport stores are not configured.");
        }
        const route = reviewRoutes.getRouteBySession(workSessionId);
        if (!route || route.status !== "active") {
          return failNoDispatch("webui_route_unavailable", "No active review route exists for this work session.");
        }

        // K-WAKE-R3-014 & K-WAKE-R3-017: External reviewer supervisor routes operate
        // WITHOUT a browser profile, browser controller, CDP session, or review thread!
        const isExternalRoute = Boolean(
          route.reviewerTransport
          && !["mcp_app", "native_cdp", "manual"].includes(route.reviewerTransport),
        );
        if (isExternalRoute && deps.db) {
          decisionStore.recordDispatched(decisionRow.id);
          const workspaceSessionId = workSessions.get(workSessionId)?.workspaceSessionId ?? "";
          // K-WAKE-R5-001: Compute and persist the exact canonical protocol packet
          // hash at admission so coordinator and packet reader agree 100%.
          const admittedPacket = createInvocationProtocolPacketReader({
            db: deps.db,
            modelDecisions: decisionStore,
          }).readSupervisorDecision({
            resourceId: decisionRow.id,
            protocol: "kontrol.webui-supervisor-decision.v1",
            workSessionId,
            workspaceSessionId,
          });
          if (!admittedPacket.ok) {
            return failNoDispatch("supervisor_packet_unavailable", admittedPacket.message);
          }
          createReviewerInvocationBroker({
            db: deps.db,
            invocations: new ReviewerInvocationStore(deps.db),
            dispatchOutbox,
          }).enqueue({
            routeId: route.id,
            routeEpoch: route.routeEpoch,
            resourceKind: "supervisor_decision",
            resourceId: decisionRow.id,
            resourceRevision: built.supervisorRevision,
            workSessionId,
            workspaceSessionId,
            submissionId: built.submissionId,
            reviewEpoch: built.reviewEpoch,
            packetSha256: admittedPacket.canonicalPacketSha256,
            protocol: "kontrol.webui-supervisor-decision.v1",
            purpose: "supervisor_transport",
            enrollmentId: route.enrollmentId,
            invocationMode: route.invocationMode ?? deriveInvocationMode(route.reviewerTransport!),
            transport: route.reviewerTransport!,
            contextPolicy: route.contextPolicy ?? deriveContextPolicyFromRouteMode(route.mode),
          });
          // Skip browser-only thread queueing — external reviewer claims via MCP directly.
        } else {
          if (!reviewThreads || route.deliveryTransport !== "native_cdp") {
            return failNoDispatch("webui_route_unavailable", "No active native_cdp review route exists for this work session.");
          }
          if (!route.browserProfileId) {
            return failNoDispatch("webui_transport_unavailable", "Active native_cdp review route has no configured browserProfileId.");
          }
          const thread = reviewThreads.getForRoute(route.id, route.routeEpoch);
          if (!thread || thread.status !== "active") {
            return failNoDispatch("webui_thread_unavailable", "No active review thread exists for the current route epoch.");
          }
          const queued = reviewThreads.queueSupervisorDecision({
            threadId: thread.id,
            decisionId: decisionRow.id,
            payload: {
              decisionId: decisionRow.id,
              workSessionId,
              inputSha256: built.input.inputSha256,
              supervisorRevision: built.supervisorRevision,
              submissionId: built.submissionId,
              reviewEpoch: built.reviewEpoch,
              inspectionComplete: built.input.inspectionComplete,
              inputTruncated: built.input.inputTruncated,
              eligibleAgents,
            },
          });
          if (!queued || queued.status !== "queued") {
            return failNoDispatch("webui_delivery_failed", "Could not queue a dispatchable WebUI supervisor decision message.");
          }
          decisionStore.recordDispatched(decisionRow.id);
          dispatchOutbox.enqueue({
            eventType: "reviewer.browser_turn.ready",
            aggregateId: queued.id,
            aggregateRevision: queued.revision,
            payload: {
              messageId: queued.id,
              threadId: thread.id,
              profileId: route.browserProfileId,
              provider: route.webuiProvider?.trim().toLowerCase() || "chatgpt",
              routeEpoch: route.routeEpoch,
              revision: queued.revision,
            },
          });
        }
        // P0-13: Durable delayed watchdog — terminates unresolved WebUI waits cleanly
        // to awaiting_human without holding the supervisor lease or polling.
        dispatchOutbox.enqueue({
          eventType: "supervisor.evaluation.watchdog",
          aggregateId: built.supervisorRunId,
          aggregateRevision: built.supervisorRevision,
          availableAt: computeWatchdogAvailableAt(run.deadlineAt),
          payload: {
            workSessionId,
            decisionId: decisionRow.id,
            expectedRevision: built.supervisorRevision,
            submissionId: built.submissionId,
            reviewEpoch: built.reviewEpoch,
          },
        });

        return {
          decision: "awaiting_human",
          reasons: [],
          pendingSettlement: true,
          pendingDecisionId: decisionRow.id,
        };
      }

      // Pass 2: durable WebUI decision committed -> verify freshness, then
      // reconcile strictly against deterministic authority.
      const latestRun = supervisorRuns.getByWorkSession(workSessionId);
      const latestSubmissionId = workSessions.get(workSessionId)?.latestSubmission?.id;
      if (!latestRun || latestRun.revision !== built.supervisorRevision || latestSubmissionId !== built.submissionId) {
        decisionStore.markSuperseded(decisionRow.id, "Supervisor state advanced before applying committed WebUI decision.");
        throw new Error("Supervisor state changed before WebUI decision could be applied.");
      }

      const inputDelivered = Boolean(
        decisionRow.inputDeliveredSha256 && decisionRow.inputDeliveredSha256 === decisionRow.inputSha256,
      );
      const reconciled = reconcileCloudDecision({
        cloudDecision: decisionRow.normalizedDecision,
        deterministicDecision: deterministicEval.decision,
        deterministicApproval: built.deterministicApproval,
        inspectionComplete: built.input.inspectionComplete,
        inputTruncated: built.input.inputTruncated,
        inputDelivered,
        eligibleAgents,
      });

      const semanticPlan: SupervisorSemanticPlan = {
        decisionId: decisionRow.id,
        summary: decisionRow.normalizedDecision.summary,
        findings: decisionRow.normalizedDecision.findings,
        workOrder: decisionRow.normalizedDecision.workOrder,
        routing: reconciled.validatedRouting,
        requestedVerification: decisionRow.normalizedDecision.requestedVerification,
        uncertainty: decisionRow.normalizedDecision.uncertainty,
      };

      return {
        decision: reconciled.decision,
        reasons: reconciled.reasons,
        semanticPlan,
      };
    },
  };
}
