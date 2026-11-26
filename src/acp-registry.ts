/**
 * Thin backward-compatible facade for Kontrol's ACP agent registry, run store,
 * dispatch-attempt tracker, output serializer, and outbound webhook outbox.
 *
 * Implementation lives in cohesive modules under `src/acp/registry/`:
 * - `types.ts` — shared models, error class, metadata sanitization, row mappers
 * - `output-store.ts` — bounded final-result serialization & UTF-8 byte ranges
 * - `agent-directory.ts` — agent identity, credentials, and liveness
 * - `run-store.ts` — durable ACP runs, dispatch attempts, reservations
 * - `webhook-outbox.ts` — policy-gated single-flight webhook delivery
 */
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import type { WebhookPolicy } from "./webhook-policy.js";
import { createAgentDirectory } from "./acp/registry/agent-directory.js";
import { createAcpRunStore } from "./acp/registry/run-store.js";
import { createWebhookOutbox } from "./acp/registry/webhook-outbox.js";
import type { AgentRegistryManager } from "./acp/registry/types.js";

export {
  coversFullByteRange,
  extractFinalAcpOutputInfo,
  FINAL_RESULT_MAX_BYTES,
  initialReportDeliveryFields,
  mergeByteRanges,
  parseByteRanges,
  serializeFinalAcpResult,
  sliceUtf8Page,
  totalCoveredBytes,
  truncateUtf8Tail,
  type ByteRange,
  type FinalAcpOutputInfo,
} from "./acp/registry/output-store.js";

export {
  AgentRegistrationError,
  hasConfirmedWorkerAttemptExit,
  type AdapterRuntimeMetadata,
  type AgentInfo,
  type AgentRegistration,
  type AgentRegistrationResult,
  type AgentRegistryManager,
  type PersistentAcpDispatchAttempt,
  type PersistentAcpRun,
  type ReportDeliveryState,
} from "./acp/registry/types.js";

export function createAgentRegistryManager(
  stateDirOrHandle: string | DatabaseHandle,
  webhookPolicy?: WebhookPolicy,
): AgentRegistryManager {
  const database =
    typeof stateDirOrHandle === "string" ? openDatabase(stateDirOrHandle) : stateDirOrHandle;
  const directory = createAgentDirectory(database);
  const runs = createAcpRunStore(database);
  const webhooks = createWebhookOutbox(database, webhookPolicy);
  directory.pruneExpired();

  return {
    ...directory,
    ...runs,
    enqueueWebhook: webhooks.enqueueWebhook,
    processWebhooks: webhooks.processWebhooks,
    drain: webhooks.drain,
    close: webhooks.close,
  };
}
