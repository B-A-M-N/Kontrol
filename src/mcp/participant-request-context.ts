/**
 * Request-scoped participant execution context (K-151-005).
 *
 * The validated envelope belongs to ONE MCP request. It must never be stored
 * on the shared connection object, where a concurrent request could overwrite
 * another request's execution authority.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface ParticipantRequestContext {
  toolName: string;
  args: unknown;
}

const storage = new AsyncLocalStorage<ParticipantRequestContext>();

export function runWithParticipantRequest<T>(context: ParticipantRequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentParticipantRequest(): ParticipantRequestContext | undefined {
  return storage.getStore();
}
