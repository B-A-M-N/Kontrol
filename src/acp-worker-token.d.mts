// Type declarations for the plain-JS worker-token module (src/acp-worker-token.mjs).
export interface WorkerTokenClaims {
  tokenVersion?: 2;
  role: "worker";
  workSessionId: string;
  workspaceSessionId: string;
  runId?: string;
  attemptNumber?: number;
  agentId?: string;
  dispatchIdempotencyKey?: string;
  executionIdentitySha256?: string;
  continuationId?: string;
  workspaceLeaseNonce?: string;
  exp: number;
  /** Restricts a locally launched PTY credential to its exact live PTY generation and review tools. */
  agentPtyReview?: {
    bindingId: string;
    processSessionId: string;
    processGeneration: number;
  };
  /** General worker-control side channel: one narrow credential per exact
   * live worker binding (PTY process generation or native ACP run attempt). */
  workerControl?: {
    kind: "pty" | "acp";
    bindingId: string;
    processSessionId?: string;
    processGeneration?: number;
    runId?: string;
    attemptNumber?: number;
    agentId?: string;
    providerGeneration?: string;
  };
}

export const TOKEN_TTL_MS: number;

export function signWorkerToken(claims: WorkerTokenClaims, secret: string): string;

export class WorkerTokenError extends Error {}

export function verifyWorkerToken(token: string, secret: string): WorkerTokenClaims;

/** Verify an HMAC-signed worker token without enforcing exp. Use only for a
 * renewal flow that revalidates the live bound process before reissuing. */
export function verifyWorkerTokenSignature(token: string, secret: string): WorkerTokenClaims;
