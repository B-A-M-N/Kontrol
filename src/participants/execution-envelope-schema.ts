/**
 * Execution-envelope schema integration (K-150-002).
 *
 * Participant mutation tools are fenced on `(workSessionId, assignmentId,
 * executionGeneration)`. The registered MCP input schema must actually let an
 * authenticated participant present that envelope; otherwise the boundary
 * rejects every legitimate caller. The envelope is never inferred from "the
 * newest assignment" - the caller proves which execution produced the call and
 * the authorization service validates it against the authenticated claim.
 */
import { z } from "zod/v4";
import { PARTICIPANT_TOOL_CONTRACTS } from "./capability-policy.js";

const ENVELOPE_SHAPE = {
  workSessionId: z.string().min(1).optional().describe("Work session this call executes under (from claim_assigned_task)."),
  assignmentId: z.string().min(1).optional().describe("Assignment ID from the claimed execution envelope. Required for participant mutations."),
  executionGeneration: z.number().int().min(1).optional().describe("Execution generation from the claimed execution envelope. Required for participant mutations."),
} as const;

export function toolRequiresExecutionEnvelope(toolName: string): boolean {
  const contract = PARTICIPANT_TOOL_CONTRACTS.get(toolName);
  return Boolean(contract && contract.executionPolicy.kind !== "none");
}

function isRawShape(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
    && typeof (value as { parse?: unknown }).parse !== "function"
    && !("_zod" in (value as object));
}

/** Add only the envelope fields the tool does not already declare. */
export function withExecutionEnvelopeSchema(
  toolName: string,
  inputSchema: unknown,
): { inputSchema: unknown; injected: readonly string[] } {
  if (!toolRequiresExecutionEnvelope(toolName) || !isRawShape(inputSchema)) {
    return { inputSchema, injected: [] };
  }
  const injected = Object.keys(ENVELOPE_SHAPE).filter((key) => !(key in inputSchema));
  if (injected.length === 0) return { inputSchema, injected };
  const extra: Record<string, unknown> = {};
  for (const key of injected) extra[key] = ENVELOPE_SHAPE[key as keyof typeof ENVELOPE_SHAPE];
  return { inputSchema: { ...inputSchema, ...extra }, injected };
}

/** Remove envelope fields that were injected only for authorization so handlers see their original arguments. */
export function stripInjectedEnvelope(args: unknown, injected: readonly string[]): unknown {
  if (injected.length === 0 || !args || typeof args !== "object" || Array.isArray(args)) return args;
  const copy = { ...(args as Record<string, unknown>) };
  for (const key of injected) delete copy[key];
  return copy;
}
