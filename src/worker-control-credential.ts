import { signWorkerToken, verifyWorkerToken, TOKEN_TTL_MS, type WorkerTokenClaims } from "./acp-worker-token.mjs";

/** A worker-control credential is bound to one exact live worker execution.
 * PTY bindings are generation-fenced by processSessionId/processGeneration;
 * native ACP bindings are fenced by runId/attemptNumber/agentId and, when
 * available, the provider generation. It intentionally grants no MCP catalog:
 * the bearer may only call narrow worker-control operations. */
export type WorkerControlBinding =
  | {
      kind: "pty";
      bindingId: string;
      workSessionId: string;
      workspaceSessionId: string;
      workspaceLeaseNonce: string;
      processSessionId: string;
      processGeneration: number;
      runId?: string;
    }
  | {
      kind: "acp";
      bindingId: string;
      workSessionId: string;
      workspaceSessionId: string;
      workspaceLeaseNonce: string;
      runId: string;
      attemptNumber: number;
      agentId: string;
      providerGeneration?: string;
    };

export function createWorkerControlToken(input: { secret: string; binding: WorkerControlBinding; now?: number }): string {
  const { binding } = input;
  const scope: NonNullable<WorkerTokenClaims["workerControl"]> = {
    kind: binding.kind,
    bindingId: binding.bindingId,
  };
  if (binding.kind === "pty") {
    scope.processSessionId = binding.processSessionId;
    scope.processGeneration = binding.processGeneration;
  } else {
    scope.runId = binding.runId;
    scope.attemptNumber = binding.attemptNumber;
    scope.agentId = binding.agentId;
    scope.providerGeneration = binding.providerGeneration;
  }
  return signWorkerToken({
    role: "worker",
    workSessionId: binding.workSessionId,
    workspaceSessionId: binding.workspaceSessionId,
    workspaceLeaseNonce: binding.workspaceLeaseNonce,
    runId: binding.runId,
    exp: (input.now ?? Date.now()) + TOKEN_TTL_MS,
    workerControl: scope,
  }, input.secret);
}

/** Verify signature, expiry, and that the exact binding fields are present.
 * Callers must still compare these claims against live registry/lease state. */
export function verifyWorkerControlClaims(input: { token: string; secret: string; now?: number }): WorkerTokenClaims & { workerControl: NonNullable<WorkerTokenClaims["workerControl"]> } {
  const claims = verifyWorkerToken(input.token, input.secret) as WorkerTokenClaims;
  if ((input.now ?? Date.now()) >= claims.exp) throw new Error("worker-control credential has expired");
  const scope = claims.workerControl;
  if (!scope || (scope.kind !== "pty" && scope.kind !== "acp") || typeof scope.bindingId !== "string") {
    throw new Error("worker-control credential has no valid binding scope");
  }
  if (typeof claims.workSessionId !== "string" || typeof claims.workspaceSessionId !== "string"
    || typeof claims.workspaceLeaseNonce !== "string") {
    throw new Error("worker-control credential lacks work-session binding");
  }
  if (scope.kind === "pty") {
    const processSessionId = scope.processSessionId;
    const processGeneration = scope.processGeneration;
    if (typeof processSessionId !== "string" || !Number.isSafeInteger(processGeneration) || (processGeneration ?? 0) < 1) {
      throw new Error("PTY worker-control credential lacks process generation");
    }
  } else {
    const { runId, attemptNumber, agentId } = scope;
    if (typeof runId !== "string" || !Number.isSafeInteger(attemptNumber) || (attemptNumber ?? 0) < 1
      || typeof agentId !== "string") {
      throw new Error("ACP worker-control credential lacks run/attempt binding");
    }
  }
  return { ...claims, workerControl: scope } as WorkerTokenClaims & { workerControl: NonNullable<WorkerTokenClaims["workerControl"]> };
}
