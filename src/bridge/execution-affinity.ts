/**
 * Shared controller-side worker execution affinity helpers for ordinary review
 * continuations, agent-reply resumptions, and committed explicit handoffs.
 */
import type { AdapterRuntimeMetadata } from "../acp-registry.js";
import {
  canonicalizeWorkerExecutionAffinity,
  compareWorkerExecutionAffinity,
  validateLoopExecutionAffinity,
  verifyExecutionIdentity,
  type RequiredWorkerExecutionAffinity,
  type WorkSessionExecutionBinding,
} from "../review-thread/worker-execution-identity.js";
import { bindingToRequiredAffinity } from "../work-sessions/execution-binding-store.js";
import type { BridgeConfig } from "./context.js";

/**
 * Load the durable work-session execution binding. If the initial bind write
 * was interrupted by a crash, recover generation 1 strictly from the exact
 * initial accepted dispatch attempt (attemptNumber === 1) — never from a later
 * attempt or mutable registry state.
 */
export function resolveOrRecoverExecutionBinding(
  config: Pick<BridgeConfig, "workSessions" | "agentRegistry">,
  workSessionId: string,
  runId?: string,
): WorkSessionExecutionBinding | undefined {
  const existing = config.workSessions.getExecutionBinding?.(workSessionId);
  if (existing) return existing;

  const targetRunId = runId ?? config.agentRegistry.getRunByWorkSessionId(workSessionId)?.runId;
  if (!targetRunId) return undefined;

  const attempts = config.agentRegistry.listDispatchAttemptsForRun?.(targetRunId) ?? [];
  const initialAccepted = attempts
    .filter((a) => a.status === "accepted" && a.attemptNumber === 1)
    .sort((a, b) => a.attemptNumber - b.attemptNumber)[0];
  if (!initialAccepted) return undefined;

  const verified = verifyExecutionIdentity(initialAccepted);
  if (!verified.ok) return undefined;

  const loopValid = validateLoopExecutionAffinity(verified.identity, verified.source);
  if (!loopValid.ok) return undefined;

  const bound = config.workSessions.bindInitialExecutionAffinity?.({
    workSessionId,
    identity: verified.identity,
    sourceRunId: initialAccepted.runId,
    sourceAttemptNumber: initialAccepted.attemptNumber,
    sourceDispatchIdempotencyKey: initialAccepted.dispatchIdempotencyKey,
  });
  return bound?.ok ? bound.binding : undefined;
}

/**
 * Pre-launch controller check before dispatching an ordinary continuation or
 * agent reply. Verifies that the selected live agent matches the bound agentId
 * and (when the agent advertises runtimeMetadata) that its stable harness /
 * provider / model / generation has not drifted from the session binding.
 */
export function preflightContinuationAffinity(
  binding: WorkSessionExecutionBinding,
  agent: { id: string; runtimeMetadata?: AdapterRuntimeMetadata },
  adapterMetadataOverride?: AdapterRuntimeMetadata,
): { ok: true; requiredAffinity: RequiredWorkerExecutionAffinity } | { ok: false; reason: string } {
  const requiredAffinity = bindingToRequiredAffinity(binding);
  if (agent.id !== requiredAffinity.agentId) {
    return {
      ok: false,
      reason: `Selected agent ${agent.id} does not match work session's bound agentId ${requiredAffinity.agentId}.`,
    };
  }
  const meta = (adapterMetadataOverride ?? agent.runtimeMetadata) as Record<string, unknown> | undefined;
  if (meta && typeof meta === "object" && Object.keys(meta).length > 0) {
    const advertised = canonicalizeWorkerExecutionAffinity({
      agentId: agent.id,
      ...meta,
    });
    if (advertised) {
      // Check every stable field that the live agent advertises against the
      // session's required affinity so drift is caught BEFORE HTTP dispatch.
      const mismatches: string[] = [];
      const checkIfAdvertised = (field: keyof typeof advertised.affinity) => {
        const reqVal = requiredAffinity[field];
        const advVal = advertised.affinity[field];
        if (reqVal !== undefined && advVal !== undefined && reqVal !== advVal) {
          mismatches.push(`${field}: bound=${reqVal} live=${advVal}`);
        }
      };
      checkIfAdvertised("adapter");
      checkIfAdvertised("adapterGeneration");
      checkIfAdvertised("adapterBuildId");
      checkIfAdvertised("adapterContentSha256");
      checkIfAdvertised("provider");
      checkIfAdvertised("model");
      checkIfAdvertised("runtimeGeneration");
      checkIfAdvertised("providerGeneration");
      checkIfAdvertised("providerConfigSha256");
      if (mismatches.length > 0) {
        return {
          ok: false,
          reason: `Agent ${agent.id} live runtime metadata drifted from work session execution affinity (${mismatches.join("; ")}).`,
        };
      }
    }
  }
  return { ok: true, requiredAffinity };
}

/**
 * Advance a work session's durable execution binding generation ONLY after an
 * explicitly authorized handoff has been accepted by the destination and
 * committed by Kontrol.
 */
export function transitionBindingAfterCommittedHandoff(
  config: Pick<BridgeConfig, "workSessions" | "agentRegistry">,
  input: {
    workSessionId: string;
    handoffTransferId: string;
    dispatchIdempotencyKey?: string;
    runId?: string;
    attemptNumber?: number;
  },
): { ok: true; transitioned: boolean; binding?: WorkSessionExecutionBinding } | { ok: false; reason: string } {
  const attempt = input.dispatchIdempotencyKey
    ? config.agentRegistry.getDispatchAttemptByIdempotencyKey(input.dispatchIdempotencyKey)
    : (input.runId ? config.agentRegistry.getLatestDispatchAttemptForRun(input.runId) : undefined);
  if (!attempt) return { ok: true, transitioned: false };

  const verified = verifyExecutionIdentity(attempt);
  if (!verified.ok) {
    return verified.reason === "missing"
      ? { ok: true, transitioned: false }
      : { ok: false, reason: `Destination attempt execution identity failed verification (${verified.reason}).` };
  }
  const loopValid = validateLoopExecutionAffinity(verified.identity, verified.source);
  if (!loopValid.ok) {
    // Only require strict transition when the session already had a loop binding
    // or the destination explicitly attested an incomplete identity.
    const hadBinding = Boolean(config.workSessions.getExecutionBinding?.(input.workSessionId));
    if (hadBinding) {
      return { ok: false, reason: loopValid.reason };
    }
    return { ok: true, transitioned: false };
  }
  const res = config.workSessions.transitionExecutionAffinityOnHandoff?.({
    workSessionId: input.workSessionId,
    identity: verified.identity,
    sourceRunId: attempt.runId,
    sourceAttemptNumber: input.attemptNumber ?? attempt.attemptNumber,
    sourceDispatchIdempotencyKey: attempt.dispatchIdempotencyKey,
    handoffTransferId: input.handoffTransferId,
  });
  if (!res) return { ok: true, transitioned: false };
  if (!res.ok) return { ok: false, reason: res.reason };
  return { ok: true, transitioned: true, binding: res.binding };
}

export { compareWorkerExecutionAffinity };
