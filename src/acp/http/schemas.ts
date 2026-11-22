/**
 * Zod request schemas for the ACP HTTP surface.
 *
 * Extracted verbatim from acp-server.ts (P1 decomposition).
 */
import * as z from "zod/v4";

export const acpRunRequestSchema = z.object({
  agent_name: z.string().min(1),
  input: z.array(z.object({
    parts: z.array(z.object({ content: z.string().optional() }).passthrough()).optional(),
  }).passthrough()).min(1),
  mode: z.enum(["sync", "async", "stream"]).optional(),
  session_id: z.string().min(1).optional(),
  work_session_id: z.string().min(1).optional(),
  workspace_id: z.string().min(1).optional(),
  workspace_session_id: z.string().min(1).optional(),
  webhook_url: z.string().min(1).optional(),
});

export const adapterRuntimeMetadataSchema = z.object({
  adapter: z.string().max(120).optional(),
  runtimeInstanceId: z.string().max(160).optional(),
  adapterGeneration: z.string().max(200).optional(),
  adapterBuildId: z.string().max(200).optional(),
  adapterContentSha256: z.string().max(128).optional(),
  adapterArtifactPath: z.string().max(512).optional(),
  hermesVersion: z.string().max(120).optional(),
  provider: z.string().max(120).optional(),
  model: z.string().max(200).optional(),
  providerConfigSha256: z.string().max(128).optional(),
  providerGeneration: z.string().max(200).optional(),
  runtimeGeneration: z.string().max(200).optional(),
}).strict();

export const agentRegistrationSchema = z.object({
  name: z.string().min(1).max(200),
  url: z.string().url(),
  description: z.string().max(2_000).optional(),
  publicKey: z.string().max(10_000).optional(),
  capabilities: z.array(z.string().max(200)).max(100).optional(),
  tags: z.array(z.string().max(100)).max(100).optional(),
  ttlSeconds: z.number().int().min(10).max(31_536_000).optional(),
  role: z.string().max(100).optional(),
  runtimeMetadata: adapterRuntimeMetadataSchema.optional(),
});

export const acpRunEventSchema = z.object({
  remote_run_id: z.string().min(1).optional(),
  work_session_id: z.string().min(1).optional(),
  agent_id: z.string().min(1).optional(),
  // The adapter echoes the checkout fencing token it received at dispatch.
  // Optional at the schema boundary so missing tokens receive the specific
  // workspace_lease_lost response from the lease authority, not a generic 400.
  workspace_lease_nonce: z.string().min(1).optional(),
  /** Kontrol-signed, attempt-bound authority for a confined read-only run. */
  read_only_execution_grant: z.unknown().optional(),
  // P0 #7: adapters echo the dispatch attempt number. Events from a
  // superseded attempt (an earlier continuation of the same logical run) are
  // rejected so a late event from attempt N cannot mutate attempt N+1.
  attempt_number: z.number().int().positive().optional(),
  /** Exact durable dispatch claim for delayed lifecycle delivery. */
  dispatch_idempotency_key: z.string().min(1).optional(),
  type: z.string().min(1),
  event_id: z.string().min(1).optional().describe("Stable adapter event identity for retry deduplication."),
  event_sequence: z.number().int().positive().optional().describe("Adapter-local ordering for replay."),
  payload: z.record(z.string(), z.unknown()).optional(),
});
