/**
 * ACP continuation: resume the bound run against the destination agent.
 */
import { createHash } from "node:crypto";
import { hasConfirmedWorkerAttemptExit } from "../acp-registry.js";
import { callRemoteAgent, probeAgent, selectHealthyAgent } from "../acp-gateway.js";
import { deriveStableDispatchKey } from "./dispatch-identity.js";
import { resolveBoundExecutionTarget } from "./execution-target.js";
import {
  preflightContinuationAffinity,
  resolveOrRecoverExecutionBinding,
  transitionBindingAfterCommittedHandoff,
} from "./execution-affinity.js";
import type { AgentCallResult } from "../acp-gateway.js";
import { DEFAULT_CLAIM_LEASE_MS } from "../continuation.js";
import type { Continuation } from "../continuation.js";
import type { DispatchOutboxEvent } from "../dispatch-outbox.js";
import { TERMINAL_STATUSES } from "../review-workflow.js";
import type { BridgeConfig } from "./context.js";
import { acquireCheckoutModifyLease, checkoutLeaseMetadata, renderMissionPrompt, resolveHealthyAgentUrl, reviewedProxyCapabilityDenial, workSessionInstructions } from "./shared.js";
import type { DispatchContext } from "./dispatch-context.js";
import { claimOf, markContinuationDispatchFailed, markTransferredFeedbackConsumed, recordHandoffState, supersedeContinuation } from "./dispatch-context.js";
import type { HandoffEvent } from "./dispatch-context.js";
import { evaluateAdmissionExecutionEligibility } from "../mcp-origin/admission-reservations.js";

const DISPATCH_BLOCKED_SESSION_STATUSES = new Set([...TERMINAL_STATUSES, "cancelling"]);


/** ACP continuation: resume the bound run against the destination agent. */

export const SOURCE_ACTIVE_DEFER_MS = 1_500;

export type ContinuationAdmission =
  | { kind: "deliver_to_live_worker"; workSessionId: string }
  | {
      kind: "defer_source_active";
      reason: string;
      activeRunId: string;
      activeAttemptNumber: number;
      activeDispatchKey?: string;
      delayMs: number;
    }
  | { kind: "admit_next_attempt"; runId: string; previousAttemptNumber?: number }
  | { kind: "reconciliation_required"; reason: string; runId: string; attemptNumber: number }
  | { kind: "obsolete"; reason: string };

export function evaluateContinuationAdmission(
  ctx: DispatchContext,
  continuation: Continuation,
  session: { id: string; status: string } | undefined,
  existingRun: {
    runId: string;
    status: string;
    attemptNumber?: number;
    remoteRunId?: string | null;
    workerLeaseUntil?: string | null;
    finishedAt?: string | null;
  } | undefined,
  nowMs: number = Date.now(),
): ContinuationAdmission {
  if (!session) {
    return { kind: "obsolete", reason: "session not found" };
  }
  if (DISPATCH_BLOCKED_SESSION_STATUSES.has(session.status)) {
    return { kind: "obsolete", reason: `session is ${session.status}` };
  }
  if (continuation.verdict !== "changes_requested") {
    return { kind: "obsolete", reason: `verdict is ${continuation.verdict}` };
  }
  if (ctx.liveWaiters.has(continuation.sessionId)) {
    return { kind: "deliver_to_live_worker", workSessionId: continuation.sessionId };
  }
  if (!existingRun) {
    return { kind: "obsolete", reason: "original ACP run not found" };
  }
  const latestAttempt = ctx.config.agentRegistry.getLatestDispatchAttemptForRun?.(existingRun.runId);
  if (latestAttempt?.status === "uncertain") {
    return {
      kind: "reconciliation_required",
      reason: `Latest dispatch attempt #${latestAttempt.attemptNumber} is uncertain; reconcile before admitting a new continuation attempt.`,
      runId: existingRun.runId,
      attemptNumber: latestAttempt.attemptNumber,
    };
  }
  // 1. Live, valid worker lease -> defer (preserves immediate-review race fix).
  const hasLiveWorkerLease = Boolean(
    !existingRun.finishedAt
    && existingRun.workerLeaseUntil
    && Date.parse(existingRun.workerLeaseUntil) > nowMs,
  );
  if (hasLiveWorkerLease) {
    return {
      kind: "defer_source_active",
      reason: `Source worker attempt #${existingRun.attemptNumber ?? 1} is still active (status=${existingRun.status}, leaseActive=true).`,
      activeRunId: existingRun.runId,
      activeAttemptNumber: existingRun.attemptNumber ?? 1,
      activeDispatchKey: latestAttempt?.dispatchIdempotencyKey,
      delayMs: SOURCE_ACTIVE_DEFER_MS,
    };
  }
  // 2. Authoritatively unstarted attempt -> admit eligible retry.
  if (latestAttempt?.status === "unstarted") {
    return {
      kind: "admit_next_attempt",
      runId: existingRun.runId,
      previousAttemptNumber: existingRun.attemptNumber,
    };
  }
  // 3. Exact confirmed process exit -> admit replacement (O25-006).
  // Require canonical attempt-bound exit evidence; do not fall back to
  // timestamp-only (>=) or historical run.finishedAt without exact attempt proof.
  const confirmedExit = hasConfirmedWorkerAttemptExit(existingRun, latestAttempt);
  if (confirmedExit) {
    return {
      kind: "admit_next_attempt",
      runId: existingRun.runId,
      previousAttemptNumber: existingRun.attemptNumber,
    };
  }
  // 4. Expired lease without confirmed termination -> reconcile / controlled fencing.
  const hasExpiredLease = Boolean(
    existingRun.workerLeaseUntil
    && Date.parse(existingRun.workerLeaseUntil) <= nowMs,
  );
  if (hasExpiredLease) {
    return {
      kind: "reconciliation_required",
      reason: `Source worker attempt #${latestAttempt?.attemptNumber ?? existingRun.attemptNumber ?? 1} heartbeat lease expired without confirmed process exit; reconcile before admitting replacement.`,
      runId: existingRun.runId,
      attemptNumber: latestAttempt?.attemptNumber ?? existingRun.attemptNumber ?? 1,
    };
  }
  // 5. Missing lease on a real managed execution -> fail closed.
  // Explicit synthetic fixtures (`resumeAgent` test hook or pre-attempt runs
  // without remoteRunId/lease) remain distinct from real managed executions.
  const isSyntheticFixture = Boolean(ctx.config.resumeAgent);
  const isRealManagedExecution = !isSyntheticFixture && Boolean(latestAttempt || existingRun.remoteRunId);
  if (isRealManagedExecution) {
    return {
      kind: "reconciliation_required",
      reason: `Managed source attempt #${latestAttempt?.attemptNumber ?? existingRun.attemptNumber ?? 1} is missing worker lease and confirmed process exit; failing closed until termination is established.`,
      runId: existingRun.runId,
      attemptNumber: latestAttempt?.attemptNumber ?? existingRun.attemptNumber ?? 1,
    };
  }
  // 6. Synthetic fixture without managed execution authority (no attempt, no remoteRunId, no lease).
  return {
    kind: "admit_next_attempt",
    runId: existingRun.runId,
    previousAttemptNumber: existingRun.attemptNumber,
  };
}

export function isTemporaryDispatchUnavailability(reason: string): boolean {
  return /source_attempt_active|no healthy (?:dispatchable )?agent|workspace (?:root|checkout|lease).*(?:leased|unavailable|conflict)|temporarily unavailable|resource unavailable|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|socket hang up/i.test(reason);
}

export interface ResumeTakeoverGuard {
  expectedClaimOwner: string;
  expectedSourceRunId: string;
  expectedSourceAttemptNumber?: number;
  expectedLeaseNonce?: string;
  revalidateAdmission: () => ContinuationAdmission;
}

export async function defaultResume(
  config: BridgeConfig,
  continuation: Continuation,
  session: { workspaceSessionId: string },
  destination: Pick<import("../acp-registry.js").AgentInfo, "id" | "name" | "url"> | string = "cli-coding-agent",
  contextTransfer?: { id: string; sha256: string; packet: Record<string, unknown>; fresh: boolean },
  takeoverGuard?: ResumeTakeoverGuard,
  liveProbeIdentity?: import("../review-thread/worker-execution-identity.js").CanonicalExecutionIdentity,
): Promise<AgentCallResult> {
  const previousLease = config.workSessions.getWorkspaceLeaseForSession(continuation.sessionId);
  const activePreviousLease = previousLease && Date.parse(previousLease.expiresAt) > Date.now() ? previousLease : undefined;
  const expectedLeaseNonce = takeoverGuard ? takeoverGuard.expectedLeaseNonce : previousLease?.leaseNonce;
  const leaseConflict = await acquireCheckoutModifyLease(config, session.workspaceSessionId, continuation.sessionId, {
    takeover: true,
    validateBeforeAcquire: takeoverGuard
      ? () => {
          const currentCont = config.continuationManager.get(continuation.id);
          if (!currentCont || currentCont.status !== "claimed" || currentCont.claimOwner !== takeoverGuard.expectedClaimOwner) {
            return `Continuation takeover aborted: claim changed (status=${currentCont?.status ?? "missing"}, owner=${currentCont?.claimOwner ?? "none"}).`;
          }
          const currentRun = config.agentRegistry.getRunByWorkSessionId(continuation.sessionId);
          if (
            !currentRun
            || currentRun.runId !== takeoverGuard.expectedSourceRunId
            || (takeoverGuard.expectedSourceAttemptNumber !== undefined && currentRun.attemptNumber !== takeoverGuard.expectedSourceAttemptNumber)
          ) {
            return `Continuation takeover aborted: source run or attempt changed before workspace lease takeover.`;
          }
          const currentLease = config.workSessions.getWorkspaceLeaseForSession(continuation.sessionId);
          if (currentLease?.leaseNonce !== expectedLeaseNonce) {
            return `Continuation takeover aborted: workspace lease revision changed before takeover.`;
          }
          const rechecked = takeoverGuard.revalidateAdmission();
          if (rechecked.kind !== "admit_next_attempt") {
            return rechecked.kind === "defer_source_active"
              ? `source_attempt_active: ${rechecked.reason}`
              : `Continuation takeover aborted: admission is now ${rechecked.kind} (${"reason" in rechecked ? rechecked.reason : rechecked.workSessionId}).`;
          }
          return null;
        }
      : undefined,
  });
  if (leaseConflict) {
    throw new Error(leaseConflict.content[0]?.text ?? "Unable to acquire the workspace lease for this continuation.");
  }
  const takeoverLease = config.workSessions.getWorkspaceLeaseForSession(continuation.sessionId);
  const run = config.agentRegistry.getRunByWorkSessionId(continuation.sessionId);
  const workSession = config.workSessions.get(continuation.sessionId);
  // When an already-resolved destination identity is supplied, NEVER re-resolve
  // by display name — verify the exact agentId is still alive or fail closed.
  const exactDestination = typeof destination === "string" ? undefined : destination;
  const agentName = exactDestination ? exactDestination.name : (destination as string);
  let agent: import("../acp-registry.js").AgentInfo | undefined;
  let agentUrl: string;
  if (exactDestination) {
    const liveExact = config.agentRegistry.listAlive().find((candidate) => candidate.id === exactDestination.id);
    if (!liveExact) {
      if (activePreviousLease && takeoverLease) config.workSessions.restoreWorkspaceLeaseForSession(activePreviousLease, takeoverLease.leaseNonce);
      else config.workSessions.releaseUnfencedWorkspaceLeasesForSession(continuation.sessionId);
      throw new Error(`No healthy dispatchable agent: bound identity ${exactDestination.id} (${exactDestination.name}) disappeared before dispatch.`);
    }
    agent = liveExact;
    agentUrl = exactDestination.url;
  } else {
    agent = config.agentRegistry.listAlive().find((candidate) => candidate.name === agentName);
    agentUrl = await resolveHealthyAgentUrl(config, agentName);
  }
  const missionPrompt = renderMissionPrompt(config, continuation.sessionId, continuation.promptText);
  const task = [
    continuation.promptText,
    contextTransfer?.fresh
      ? `Immutable cross-agent context transfer (sha256 ${contextTransfer.sha256}):\n${JSON.stringify(contextTransfer.packet, null, 2)}`
      : undefined,
    missionPrompt,
    `Continue from review feedback. ${workSessionInstructions(continuation.sessionId, agent, {
      task: continuation.promptText,
      taskKind: workSession?.taskKind,
      taskContract: workSession?.taskContract,
      auditCoverage: workSession?.auditCoverage,
      isContinuation: true,
      completionPolicy: workSession?.completionPolicy,
    })}`,
  ].filter(Boolean).join("\n\n");
  try {
    const capabilityDenial = reviewedProxyCapabilityDenial(agent, workSession?.completionPolicy, workSession?.workflowMode);
    if (capabilityDenial) throw new Error(capabilityDenial);
    let requiredExecutionAffinity: import("../review-thread/worker-execution-identity.js").RequiredWorkerExecutionAffinity | undefined;
    if (!contextTransfer && agent) {
      const binding = resolveOrRecoverExecutionBinding(config, continuation.sessionId, run?.runId);
      if (binding) {
        const preflight = preflightContinuationAffinity(
          binding,
          agent,
          (liveProbeIdentity as unknown as import("../acp-registry.js").AdapterRuntimeMetadata | undefined)
            ?? config.agentRegistry.getAgentAdapterMetadata?.(agent.id),
        );
        if (!preflight.ok) {
          throw new Error(preflight.reason);
        }
        requiredExecutionAffinity = preflight.requiredAffinity;
      }
    }
    const result = await callRemoteAgent(
      { agentRegistry: config.agentRegistry, workspaces: config.workspaces, workSessions: config.workSessions, eventStore: config.eventStore, adapterSecret: config.adapterSecret },
      {
      agentUrl,
      agentName,
      agentId: exactDestination ? exactDestination.id : agent?.id,
      task,
      workspaceSessionId: session.workspaceSessionId,
      workSessionId: continuation.sessionId,
      existingRunId: run?.runId,
      dispatchIdempotencyKey: deriveStableDispatchKey(config.agentRegistry, run?.runId, {
        workSessionId: continuation.sessionId,
        intentId: continuation.id,
        feedbackEpoch: continuation.reviewEpoch,
        latestFeedbackId: continuation.feedbackEventId,
        agentId: agent?.id ?? agentName,
        task,
      }),
      continuationId: continuation.id,
      ...(requiredExecutionAffinity ? { requiredExecutionAffinity } : {}),
      ...(contextTransfer ? { contextTransfer } : {}),
      ...checkoutLeaseMetadata(config, continuation.sessionId),
      mode: "async",
      fireAndForget: true,
      },
    );
    if (result.status === "failed") {
      if (activePreviousLease && takeoverLease) config.workSessions.restoreWorkspaceLeaseForSession(activePreviousLease, takeoverLease.leaseNonce);
      else config.workSessions.releaseUnfencedWorkspaceLeasesForSession(continuation.sessionId);
    }
    return result;
  } catch (error) {
    if (activePreviousLease && takeoverLease) config.workSessions.restoreWorkspaceLeaseForSession(activePreviousLease, takeoverLease.leaseNonce);
    else config.workSessions.releaseUnfencedWorkspaceLeasesForSession(continuation.sessionId);
    throw error;
  }
}

export async function dispatchAcpContinuation(
  ctx: DispatchContext,
  claimed: Continuation,
  cont: Continuation,
  handoff: HandoffEvent | undefined,
  outboxEvent?: DispatchOutboxEvent,
): Promise<"completed" | "deferred" | "failed"> {
      if (ctx.config.db) {
        const admElig = evaluateAdmissionExecutionEligibility(ctx.config.db, claimed.sessionId);
        if (!admElig.allowed) {
          ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
          if (outboxEvent) {
            ctx.config.dispatchOutbox?.markSuspended(
              claimOf(outboxEvent),
              `admission_quarantined:${admElig.reason}: ${admElig.detail}`,
            );
          }
          return "deferred";
        }
      }
      const handoffPayload = handoff?.payload as Record<string, unknown> | undefined;
      const existingRun = ctx.config.agentRegistry.getRunByWorkSessionId(claimed.sessionId);
      if (!existingRun) {
        ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
        ctx.config.eventStore.appendEvent({
          type: "continuation.dispatch_failed",
          sessionId: claimed.sessionId,
          payload: {
            continuationId: claimed.id,
            reason: "Original ACP run not found",
          },
        });
        markContinuationDispatchFailed(ctx.config, outboxEvent, claimed, "Original ACP run not found");
        return "failed";
      }
      const session = ctx.config.workSessions.get(claimed.sessionId);
      if (!session) {
        ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
        ctx.config.eventStore.appendEvent({
          type: "continuation.dispatch_failed",
          sessionId: claimed.sessionId,
          payload: { continuationId: claimed.id, reason: "Work session not found" },
        });
        markContinuationDispatchFailed(ctx.config, outboxEvent, claimed, "Work session not found");
        return "failed";
      }
      const missionPacket = ctx.config.missionLedger?.getPacket(claimed.sessionId);
      const preferredAgent = missionPacket?.workOrders[0]?.preferredAgent;
      const requestedDestinationId = typeof handoffPayload?.toAgentId === "string"
        ? handoffPayload.toAgentId
        : undefined;
      let selectedAgent: import("../acp-registry.js").AgentInfo | undefined;
      let probedExecutionIdentity: import("../review-thread/worker-execution-identity.js").CanonicalExecutionIdentity | undefined;

      if (handoff) {
        // Explicit handoff: route strictly to the reviewer-selected destination.
        // When `toAgentId` is present, never route to a same-name replacement.
        const handoffAgentName = (typeof handoffPayload?.toAgent === "string" ? handoffPayload.toAgent : undefined)
          || preferredAgent
          || existingRun.agentName;
        if (requestedDestinationId) {
          const exactDest = ctx.config.agentRegistry.listAlive().find((candidate) => candidate.id === requestedDestinationId);
          if (!exactDest) {
            const detail = `Selected destination identity ${requestedDestinationId} is unavailable; a new handoff is required.`;
            recordHandoffState(ctx.config, cont.sessionId, handoff, "blocked", detail);
            ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
            outboxEvent
              ? ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), DEFAULT_CLAIM_LEASE_MS, detail)
              : undefined;
            return "deferred";
          }
          const probe = await probeAgent(exactDest.url, ctx.config.adapterSecret);
          if (!probe.healthy) {
            const probeDetail = [
              probe.failureCategory ? `category=${probe.failureCategory}` : undefined,
              probe.status ? `http=${probe.status}` : undefined,
              probe.error ?? probe.note,
            ].filter(Boolean).join(" ");
            const detail = `Selected destination ${exactDest.name} (${exactDest.id}) is unhealthy${probeDetail ? ` (${probeDetail})` : ""}.`;
            recordHandoffState(ctx.config, cont.sessionId, handoff, "blocked", detail);
            ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
            outboxEvent
              ? ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), DEFAULT_CLAIM_LEASE_MS, detail)
              : undefined;
            return "deferred";
          }
          selectedAgent = exactDest;
        } else {
          const selection = await selectHealthyAgent(ctx.config.agentRegistry.listAlive(), {
            name: handoffAgentName,
            role: "agent",
            adapterSecret: ctx.config.adapterSecret,
          });
          if (!selection.agent) {
            recordHandoffState(ctx.config, cont.sessionId, handoff, "blocked", `No healthy registered destination agent named ${handoffAgentName}.`);
            ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
            outboxEvent
              ? ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), DEFAULT_CLAIM_LEASE_MS, "No healthy agent available")
              : undefined;
            return "deferred";
          }
          selectedAgent = selection.agent;
        }
      } else {
        // Ordinary continuation (changes_requested / resume): route strictly to
        // the exact producer agentId bound to the submission / latest accepted
        // attempt — NEVER fall back to a same-name replacement adapter.
        const latestSubmission = ctx.config.workSessions.getLatestSubmission(claimed.sessionId);
        const bound = resolveBoundExecutionTarget({
          config: ctx.config,
          runId: existingRun.runId,
          workSessionId: claimed.sessionId,
          expectedDispatchKey: latestSubmission?.producerDispatchIdempotencyKey,
          expectedAgentId: latestSubmission?.producerAgentId ?? existingRun.agentId,
          expectedExecutionIdentitySha256: latestSubmission?.producerExecutionIdentitySha256,
        });
        if (bound.ok) {
          const probe = await probeAgent(bound.agent.url, ctx.config.adapterSecret);
          if (probe.healthy) {
            probedExecutionIdentity = probe.executionIdentity;
            const liveBinding = resolveOrRecoverExecutionBinding(ctx.config, claimed.sessionId, existingRun.runId);
            if (liveBinding) {
              const liveCheck = preflightContinuationAffinity(
                liveBinding,
                bound.agent,
                (probedExecutionIdentity as unknown as import("../acp-registry.js").AdapterRuntimeMetadata | undefined)
                  ?? ctx.config.agentRegistry.getAgentAdapterMetadata?.(bound.agent.id),
              );
              if (!liveCheck.ok) {
                const detail = `Bound worker harness/model drifted (${liveCheck.reason}); restore original model or issue explicit handoff.`;
                ctx.config.eventStore.appendEvent({
                  type: "continuation.worker_identity_drift",
                  sessionId: claimed.sessionId,
                  payload: {
                    continuationId: claimed.id,
                    expectedAgentId: bound.agent.id,
                    expected: {
                      agentId: liveBinding.agentId,
                      adapter: liveBinding.adapter,
                      provider: liveBinding.provider,
                      model: liveBinding.model,
                    },
                    ...(probedExecutionIdentity ? { observed: probedExecutionIdentity } : {}),
                    reason: liveCheck.reason,
                    detail,
                    requiresExplicitHandoff: true,
                  },
                });
                ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
                outboxEvent
                  ? ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), DEFAULT_CLAIM_LEASE_MS, detail)
                  : undefined;
                return "deferred";
              }
            }
            selectedAgent = bound.agent;
          } else {
            const probeDetail = [
              probe.failureCategory ? `category=${probe.failureCategory}` : undefined,
              probe.status ? `http=${probe.status}` : undefined,
              probe.error ?? probe.note,
            ].filter(Boolean).join(" ");
            const detail = `Original worker ${bound.agent.name} (${bound.agent.id}) is unhealthy${probeDetail ? ` (${probeDetail})` : ""}; waiting or explicit handoff required.`;
            ctx.config.eventStore.appendEvent({
              type: "continuation.worker_unavailable",
              sessionId: claimed.sessionId,
              payload: {
                continuationId: claimed.id,
                reason: "agent_unhealthy",
                expectedAgentId: bound.agent.id,
                failureCategory: probe.failureCategory,
                httpStatus: probe.status,
                detail,
                requiresExplicitHandoff: true,
              },
            });
            ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
            outboxEvent
              ? ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), DEFAULT_CLAIM_LEASE_MS, detail)
              : undefined;
            return "deferred";
          }
        } else if (bound.reason === "attempt_not_found" && (latestSubmission?.producerAgentId || existingRun.agentId)) {
          // Run has a durable exact agentId (e.g., pre-attempt run or synthetic
          // unit fixture) without a dispatch-attempt row: route STRICTLY by exact
          // agentId (NEVER by agentName) and verify health.
          const exactAgentId = latestSubmission?.producerAgentId ?? existingRun.agentId!;
          const exactAgent = ctx.config.agentRegistry.listAlive().find((candidate) => candidate.id === exactAgentId);
          if (!exactAgent) {
            const detail = `Exact agent identity ${exactAgentId} is no longer registered; explicit handoff required.`;
            ctx.config.eventStore.appendEvent({
              type: "continuation.worker_unavailable",
              sessionId: claimed.sessionId,
              payload: { continuationId: claimed.id, reason: "agent_identity_unavailable", expectedAgentId: exactAgentId, detail, requiresExplicitHandoff: true },
            });
            ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
            outboxEvent ? ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), DEFAULT_CLAIM_LEASE_MS, detail) : undefined;
            return "deferred";
          }
          const probe = await probeAgent(exactAgent.url, ctx.config.adapterSecret);
          if (!probe.healthy) {
            const probeDetail = [probe.failureCategory ? `category=${probe.failureCategory}` : undefined, probe.status ? `http=${probe.status}` : undefined, probe.error ?? probe.note].filter(Boolean).join(" ");
            const detail = `Original worker ${exactAgent.name} (${exactAgent.id}) is unhealthy${probeDetail ? ` (${probeDetail})` : ""}; waiting or explicit handoff required.`;
            ctx.config.eventStore.appendEvent({
              type: "continuation.worker_unavailable",
              sessionId: claimed.sessionId,
              payload: { continuationId: claimed.id, reason: "agent_unhealthy", expectedAgentId: exactAgent.id, failureCategory: probe.failureCategory, httpStatus: probe.status, detail, requiresExplicitHandoff: true },
            });
            ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
            outboxEvent ? ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), DEFAULT_CLAIM_LEASE_MS, detail) : undefined;
            return "deferred";
          }
          selectedAgent = exactAgent;
        } else {
          const isLegacyUnbound = bound.reason === "attempt_not_found" && !existingRun.agentId && !latestSubmission?.producerAgentId;
          const reason = isLegacyUnbound ? "legacy_execution_identity_unbound" : bound.reason;
          const detail = isLegacyUnbound
            ? `Legacy run ${existingRun.runId} lacks durable execution identity; refusing name-based continuation fallback. Explicit handoff required.`
            : bound.detail;
          ctx.config.eventStore.appendEvent({
            type: "continuation.worker_unavailable",
            sessionId: claimed.sessionId,
            payload: {
              continuationId: claimed.id,
              reason,
              expectedAgentId: bound.expectedAgentId,
              detail,
              requiresExplicitHandoff: true,
            },
          });
          ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
          outboxEvent
            ? ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), DEFAULT_CLAIM_LEASE_MS, detail)
            : undefined;
          return "deferred";
        }
      }
      const selection = { agent: selectedAgent };
      const agentName = selectedAgent.name;

      const initialTransferPacket = handoffPayload?.toAgentId === selection.agent.id
        ? handoffPayload.contextTransferPacket as Record<string, unknown> | undefined
        : undefined;
      const transferId = typeof handoffPayload?.transferId === "string" && initialTransferPacket
        ? handoffPayload.transferId
        : undefined;
      const previousAttempt = ctx.config.agentRegistry.getLatestDispatchAttemptForRun(existingRun.runId);
      const previousAgentId = previousAttempt?.agentId ?? existingRun.agentId;
      const switchingAgent = Boolean(transferId && previousAgentId && previousAgentId !== selection.agent.id);
      const retryingKnownUnstartedTransfer = Boolean(
        transferId
        && previousAttempt?.agentId === selection.agent.id
        && previousAttempt.status === "unstarted",
      );
      const freshContextTransfer = switchingAgent || retryingKnownUnstartedTransfer;
      const liveSourceLease = Boolean(
        switchingAgent
        && !TERMINAL_STATUSES.has(existingRun.status)
        && existingRun.status !== "cancelling"
        && existingRun.workerLeaseUntil
        && Date.parse(existingRun.workerLeaseUntil) > Date.now(),
      );
      if (liveSourceLease && handoff) {
        recordHandoffState(ctx.config, cont.sessionId, handoff, "quiescing_source", "The source attempt still owns a live workspace lease.");
        ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
        outboxEvent
          ? ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), DEFAULT_CLAIM_LEASE_MS, "Waiting for source worker quiescence")
          : undefined;
        return "deferred";
      }
      if (switchingAgent && handoff) {
        recordHandoffState(ctx.config, cont.sessionId, handoff, "quiescing_source", "Source worker quiescence is confirmed; destination preparation may proceed.");
      }
      const transferPacket = transferId && initialTransferPacket
        ? {
            ...initialTransferPacket,
            continuation: {
              continuationId: claimed.id,
              reviewEpoch: claimed.reviewEpoch,
              prompt: claimed.promptText,
            },
            priorWork: {
              ...(initialTransferPacket.priorWork as Record<string, unknown> | undefined),
              latestRunOutput: existingRun.outputPreview,
              latestSubmission: session.latestSubmission ? {
                submissionId: session.latestSubmission.id,
                message: session.latestSubmission.message,
                reviewEpoch: session.latestSubmission.reviewEpoch,
                files: session.latestSubmission.files,
                diffSha256: session.latestSubmission.diffSha256,
              } : undefined,
            },
            checkpoint: session.latestSubmission ? {
              submissionId: session.latestSubmission.id,
              snapshotKind: session.latestSubmission.snapshotKind,
              snapshotRef: session.latestSubmission.snapshotRef,
              reviewEpoch: session.latestSubmission.reviewEpoch,
            } : initialTransferPacket.checkpoint,
            latestReviewerFeedback: session.latestFeedback ? {
              feedbackId: session.latestFeedback.id,
              submissionId: session.latestFeedback.submissionId,
              verdict: session.latestFeedback.verdict,
              comments: session.latestFeedback.comments,
              requiredActions: session.latestFeedback.requiredActionsJson ? JSON.parse(session.latestFeedback.requiredActionsJson) : undefined,
              allowedNextActions: session.latestFeedback.allowedNextActionsJson ? JSON.parse(session.latestFeedback.allowedNextActionsJson) : undefined,
              reviewerId: session.latestFeedback.reviewerId,
              createdAt: session.latestFeedback.createdAt,
            } : initialTransferPacket.latestReviewerFeedback,
          }
        : undefined;
      const transferSha256 = transferPacket ? createHash("sha256").update(JSON.stringify(transferPacket)).digest("hex") : undefined;
      if (transferId && transferPacket && handoff) {
        ctx.config.eventStore.appendEvent({
          type: "session.handoff.context",
          sessionId: claimed.sessionId,
          payload: { transferId, contextTransferPacket: transferPacket, contextTransferSha256: transferSha256 },
        });
      }

      let requiresDispatchReconciliation = false;
      let uncertainAttemptIdentity: {
        runId: string;
        attemptNumber?: number;
        dispatchIdempotencyKey?: string;
        agentId?: string;
      } | undefined;
      const checkPreDispatchAdmission = () => {
        const currentSession = ctx.config.workSessions.get(claimed.sessionId);
        const currentRun = ctx.config.agentRegistry.getRunByWorkSessionId(claimed.sessionId);
        return evaluateContinuationAdmission(ctx, claimed, currentSession, currentRun);
      };
      const handleNonAdmitted = (admission: ContinuationAdmission): "completed" | "deferred" | "failed" | null => {
        if (admission.kind === "admit_next_attempt") return null;
        if (admission.kind === "obsolete") {
          supersedeContinuation(ctx.config, claimed.id, claimed.sessionId, admission.reason);
          return "completed";
        }
        if (admission.kind === "deliver_to_live_worker") {
          ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
          if (outboxEvent) {
            ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), 5_000, "Live waiter active; deferring outbox acknowledgement until durable consumption.");
          }
          return "deferred";
        }
        if (admission.kind === "defer_source_active") {
          ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
          if (outboxEvent) {
            ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), admission.delayMs, admission.reason);
          }
          ctx.config.eventStore.appendEvent({
            type: "continuation.deferred_source_active",
            sessionId: claimed.sessionId,
            payload: {
              continuationId: claimed.id,
              runId: admission.activeRunId,
              attemptNumber: admission.activeAttemptNumber,
              ...(admission.activeDispatchKey ? { dispatchId: admission.activeDispatchKey } : {}),
              reason: admission.reason,
            },
          });
          return "deferred";
        }
        // reconciliation_required
        const persisted = ctx.config.continuationManager.markReconciliationRequired({
          id: claimed.id,
          claimOwner: ctx.dispatcherId,
          targetRunId: admission.runId,
          reason: admission.reason,
        });
        if (persisted && transferId && handoff) {
          recordHandoffState(ctx.config, claimed.sessionId, handoff, "reconciliation_required", admission.reason);
        }
        if (outboxEvent) {
          ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), DEFAULT_CLAIM_LEASE_MS, admission.reason);
        }
        return "deferred";
      };
      try {
        const preDispatchOutcome = handleNonAdmitted(checkPreDispatchAdmission());
        if (preDispatchOutcome) return preDispatchOutcome;
        if (ctx.config.beforeContinuationDispatch) {
          await ctx.config.beforeContinuationDispatch(claimed, claimed.sessionId);
          const afterHookOutcome = handleNonAdmitted(checkPreDispatchAdmission());
          if (afterHookOutcome) return afterHookOutcome;
        }

        let result: AgentCallResult;
        if (ctx.config.resumeAgent) {
          // Test hook: treat a resolved hook as a successful dispatch. The real
          // run identity is unknown in this case, so fall back to the claimed
          // continuation id as the delivered-run marker.
          await ctx.config.resumeAgent(claimed, claimed.sessionId);
          result = { runId: existingRun?.runId ?? claimed.id, agentName, attemptNumber: existingRun?.attemptNumber ?? 1, status: "running", output: "" };
        } else {
          const preTakeoverRun = ctx.config.agentRegistry.getRunByWorkSessionId(claimed.sessionId);
          const preTakeoverLease = ctx.config.workSessions.getWorkspaceLeaseForSession(claimed.sessionId);
          result = await defaultResume(
            ctx.config,
            claimed,
            session,
            selectedAgent,
            transferId && transferPacket && transferSha256
              ? { id: transferId, sha256: transferSha256, packet: transferPacket, fresh: freshContextTransfer }
              : undefined,
            {
              expectedClaimOwner: ctx.dispatcherId,
              expectedSourceRunId: preTakeoverRun?.runId ?? existingRun.runId,
              expectedSourceAttemptNumber: preTakeoverRun?.attemptNumber ?? existingRun.attemptNumber,
              expectedLeaseNonce: preTakeoverLease?.leaseNonce,
              revalidateAdmission: checkPreDispatchAdmission,
            },
            probedExecutionIdentity,
          );
        }

        // callRemoteAgent() catches transport errors and returns status:"failed"
        // instead of throwing. Treat that as a failed dispatch so the claim is
        // RELEASED (not marked delivered) and a later wakeup retries it.
        if (result.status === "failed") {
          throw new Error(result.error ?? "ACP continuation dispatch failed");
        }
        if (result.status === "uncertain") {
          requiresDispatchReconciliation = true;
          uncertainAttemptIdentity = {
            runId: result.runId,
            attemptNumber: result.attemptNumber,
            dispatchIdempotencyKey: result.dispatchIdempotencyKey,
            agentId: result.agentId ?? selectedAgent.id,
          };
          throw new Error(
            transferId
              ? "Cross-agent transfer dispatch is uncertain; reconcile the exact destination attempt before retrying."
              : "ACP continuation dispatch is uncertain; reconcile the exact destination attempt before retrying.",
          );
        }

        // O25-005: Resolve exact producing dispatch identity from the result itself
        // (never via an unconstrained latest-attempt query).
        const resolvedAcceptedIdentity = (() => {
          const direct = result.acceptedDispatchIdentity;
          if (
            direct
            && direct.runId === result.runId
            && direct.attemptNumber === result.attemptNumber
            && direct.dispatchIdempotencyKey
            && direct.remoteRunId === result.remoteRunId
          ) {
            return direct;
          }
          if (result.dispatchIdempotencyKey) {
            const exactAttempt = ctx.config.agentRegistry.getDispatchAttemptByIdempotencyKey?.(result.dispatchIdempotencyKey);
            if (
              exactAttempt
              && exactAttempt.runId === result.runId
              && exactAttempt.attemptNumber === result.attemptNumber
              && (!result.remoteRunId || !exactAttempt.remoteRunId || exactAttempt.remoteRunId === result.remoteRunId)
            ) {
              const effectiveRemoteRunId = result.remoteRunId ?? exactAttempt.remoteRunId;
              if (effectiveRemoteRunId) {
                return {
                  runId: exactAttempt.runId,
                  attemptNumber: exactAttempt.attemptNumber,
                  dispatchIdempotencyKey: exactAttempt.dispatchIdempotencyKey,
                  agentId: exactAttempt.agentId ?? result.agentId ?? selectedAgent.id,
                  remoteRunId: effectiveRemoteRunId,
                  ...(exactAttempt.executionIdentitySha256 ? { executionIdentitySha256: exactAttempt.executionIdentitySha256 } : {}),
                };
              }
            }
          }
          return undefined;
        })();

        // Persist the REAL kontrol run id so reconciliation/delivery records are
        // accurate (the dispatcher id is not a run identity).
        const delivered = ctx.config.continuationManager.markDelivered({
          id: claimed.id,
          expectedStatus: "claimed",
          claimOwner: ctx.dispatcherId,
          targetRunId: result.runId,
        });
        if (!delivered) {
          // O25-002 & O25-005: Separate Operation A (durable acceptance evidence,
          // surviving claim expiration) from Operation B (fenced continuation
          // projection transition that NEVER overwrites another dispatcher's claim).
          const acceptedDispatchKey = resolvedAcceptedIdentity?.dispatchIdempotencyKey;
          const acceptedRemoteRunId = resolvedAcceptedIdentity?.remoteRunId ?? result.remoteRunId;
          const acceptedAgentId = resolvedAcceptedIdentity?.agentId ?? result.agentId ?? selectedAgent.id;
          const casReason = "Destination accepted continuation execution but markDelivered CAS failed; reconcile exact accepted attempt without launching another.";

          // Operation B: Fenced transition — only succeeds if this dispatcher still
          // owns the claim OR the claim expired to an unclaimed `pending` row.
          const transitioned = ctx.config.continuationManager.markReconciliationRequired({
            id: claimed.id,
            claimOwner: ctx.dispatcherId,
            targetRunId: result.runId,
            reason: casReason,
            acceptedAttemptNumber: resolvedAcceptedIdentity?.attemptNumber ?? result.attemptNumber,
            acceptedDispatchKey,
            remoteRunId: acceptedRemoteRunId,
            acceptanceEvidence: {
              continuationId: claimed.id,
              logicalRunId: result.runId,
              acceptedAttemptNumber: resolvedAcceptedIdentity?.attemptNumber ?? result.attemptNumber,
              acceptedDispatchKey,
              agentId: acceptedAgentId,
              remoteRunId: acceptedRemoteRunId,
              ...(resolvedAcceptedIdentity?.executionIdentitySha256 ? { executionIdentitySha256: resolvedAcceptedIdentity.executionIdentitySha256 } : {}),
              status: result.status,
              isHandoff: Boolean(transferId && handoff),
              recordedAt: new Date().toISOString(),
            },
            allowPendingUnclaimed: true,
          });

          // Operation A: Always record durable acceptance evidence in the event log
          // (the dispatch-attempt ledger already holds the exact accepted attempt),
          // even when claim ownership was lost to another dispatcher or completed.
          const acceptanceEvidence = {
            continuationId: claimed.id,
            logicalRunId: result.runId,
            acceptedAttemptNumber: resolvedAcceptedIdentity?.attemptNumber ?? result.attemptNumber,
            acceptedDispatchKey,
            agentId: acceptedAgentId,
            remoteRunId: acceptedRemoteRunId,
            ...(resolvedAcceptedIdentity?.executionIdentitySha256 ? { executionIdentitySha256: resolvedAcceptedIdentity.executionIdentitySha256 } : {}),
            status: result.status,
            isHandoff: Boolean(transferId && handoff),
            claimOwner: ctx.dispatcherId,
            reconciliationTransitioned: transitioned,
            claimLost: !transitioned,
            recordedAt: new Date().toISOString(),
          };
          if (transitioned && transferId && handoff) {
            recordHandoffState(ctx.config, claimed.sessionId, handoff, "reconciliation_required", casReason);
          }
          ctx.config.eventStore.appendEvent({
            type: "continuation.reconciliation_required",
            sessionId: claimed.sessionId,
            payload: acceptanceEvidence,
          });
          outboxEvent
            ? ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), DEFAULT_CLAIM_LEASE_MS, "continuation delivery CAS failed; reconciliation required")
            : undefined;
          return "deferred";
        }

        if (transferId && handoff) {
          recordHandoffState(ctx.config, claimed.sessionId, handoff, "destination_ready");
          recordHandoffState(ctx.config, claimed.sessionId, handoff, "committed");
          transitionBindingAfterCommittedHandoff(ctx.config, {
            workSessionId: claimed.sessionId,
            handoffTransferId: transferId,
            dispatchIdempotencyKey: result.dispatchIdempotencyKey,
            runId: result.runId ?? existingRun.runId,
            attemptNumber: result.attemptNumber,
          });
          // The immutable transfer packet carries the latest reviewer feedback
          // into the destination's fresh provider session. Mark that feedback
          // consumed only after destination acceptance is durably recorded, so
          // its first await_review_feedback cannot replay the already delivered
          // changes_requested event as though it were round-two feedback.
          markTransferredFeedbackConsumed(ctx.config, claimed.sessionId, transferPacket);
        }

        // Publish after the continuation is delivered so subscribers react without
        // a poll, and ordering is: feedback -> continuation -> delivered event.
        ctx.config.eventStore.appendEvent({
          type: "continuation.delivered",
          sessionId: claimed.sessionId,
          payload: {
            continuationId: claimed.id,
            runId: result.runId,
            remoteRunId: resolvedAcceptedIdentity?.remoteRunId ?? result.remoteRunId,
            attemptNumber: resolvedAcceptedIdentity?.attemptNumber ?? result.attemptNumber,
            ...(resolvedAcceptedIdentity?.dispatchIdempotencyKey ? { dispatchIdempotencyKey: resolvedAcceptedIdentity.dispatchIdempotencyKey } : {}),
            ...(resolvedAcceptedIdentity?.agentId ? { agentId: resolvedAcceptedIdentity.agentId } : {}),
            ...(resolvedAcceptedIdentity?.executionIdentitySha256 ? { executionIdentitySha256: resolvedAcceptedIdentity.executionIdentitySha256 } : {}),
          },
        });
        return "completed";
      } catch (error) {
        // Availability failures release the logical outbox row with backoff;
        // only genuine failures consume the dead-letter budget.
        const reason = error instanceof Error ? error.message : String(error);
        if (requiresDispatchReconciliation) {
          const targetRunId = uncertainAttemptIdentity?.runId ?? existingRun.runId;
          const exactUncertainAttempt = uncertainAttemptIdentity?.dispatchIdempotencyKey
            ? ctx.config.agentRegistry.getDispatchAttemptByIdempotencyKey?.(uncertainAttemptIdentity.dispatchIdempotencyKey)
            : ctx.config.agentRegistry.getLatestDispatchAttemptForRun(targetRunId);
          const persisted = (exactUncertainAttempt || !transferId) && ctx.config.continuationManager.markReconciliationRequired({
            id: claimed.id,
            claimOwner: ctx.dispatcherId,
            targetRunId,
            reason,
            ...(exactUncertainAttempt ? {
              acceptedAttemptNumber: exactUncertainAttempt.attemptNumber,
              acceptedDispatchKey: exactUncertainAttempt.dispatchIdempotencyKey,
            } : uncertainAttemptIdentity?.attemptNumber !== undefined ? {
              acceptedAttemptNumber: uncertainAttemptIdentity.attemptNumber,
              acceptedDispatchKey: uncertainAttemptIdentity.dispatchIdempotencyKey,
            } : {}),
            allowPendingUnclaimed: true,
          });
          if (persisted && transferId && handoff) {
            recordHandoffState(ctx.config, claimed.sessionId, handoff, "reconciliation_required", reason);
          }
          if (outboxEvent) ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), DEFAULT_CLAIM_LEASE_MS, reason);
          return "deferred";
        }
        ctx.config.continuationManager.release(ctx.dispatcherId, { id: claimed.id });
        if (transferId && handoff) recordHandoffState(ctx.config, claimed.sessionId, handoff, "blocked", reason);
        if (isTemporaryDispatchUnavailability(reason)) {
          const backoffMs = /source_attempt_active/i.test(reason) ? SOURCE_ACTIVE_DEFER_MS : DEFAULT_CLAIM_LEASE_MS;
          outboxEvent
            ? ctx.config.dispatchOutbox?.release(claimOf(outboxEvent), backoffMs, reason)
            : undefined;
          return "deferred";
        }
        markContinuationDispatchFailed(ctx.config, outboxEvent, claimed, reason || "ACP continuation dispatch failed");
        return "failed";
      }
  }
