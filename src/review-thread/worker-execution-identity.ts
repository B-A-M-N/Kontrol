import { createHash } from "node:crypto";
import { z } from "zod/v4";
import type {
  AdapterRuntimeMetadata,
  AgentRegistryManager,
  PersistentAcpDispatchAttempt,
  PersistentAcpRun,
} from "../acp-registry.js";

const HEX_SHA256_RE = /^[a-f0-9]{64}$/i;
const nonEmptyStr = (max: number) => z.string().trim().min(1).max(max);

export const peerExecutionIdentitySchema = z.object({
  agent_id: nonEmptyStr(160).optional(),
  agentId: nonEmptyStr(160).optional(),
  runtime_instance_id: nonEmptyStr(160).optional(),
  runtimeInstanceId: nonEmptyStr(160).optional(),
  adapter: nonEmptyStr(120).optional(),
  adapter_generation: nonEmptyStr(200).optional(),
  adapterGeneration: nonEmptyStr(200).optional(),
  adapter_build_id: nonEmptyStr(200).optional(),
  adapterBuildId: nonEmptyStr(200).optional(),
  adapter_content_sha256: z.string().regex(HEX_SHA256_RE, "must be 64-char hex sha256").optional(),
  adapterContentSha256: z.string().regex(HEX_SHA256_RE, "must be 64-char hex sha256").optional(),
  hermes_version: nonEmptyStr(120).optional(),
  hermesVersion: nonEmptyStr(120).optional(),
  runtime_generation: nonEmptyStr(200).optional(),
  runtimeGeneration: nonEmptyStr(200).optional(),
  provider: nonEmptyStr(120).optional(),
  model: nonEmptyStr(200).optional(),
  provider_generation: nonEmptyStr(200).optional(),
  providerGeneration: nonEmptyStr(200).optional(),
  provider_config_sha256: z.string().regex(HEX_SHA256_RE, "must be 64-char hex sha256").optional(),
  providerConfigSha256: z.string().regex(HEX_SHA256_RE, "must be 64-char hex sha256").optional(),
}).strict();

export type PeerExecutionIdentityValidation =
  | {
      ok: true;
      identity: CanonicalExecutionIdentity;
      identityJson: string;
      identitySha256: string;
    }
  | {
      ok: false;
      reason: string;
    };

/**
 * Strictly validate an adapter-supplied `execution_identity` object before
 * canonicalization. Rejects non-objects, empty objects, missing/mismatched
 * `agent_id`, malformed SHA-256 fields, and incomplete Hermes attestations so
 * malformed payloads can NEVER be upgraded into `peer_acceptance`/`peer_replay`.
 */
export function validatePeerExecutionIdentity(
  raw: unknown,
  expectedAgentId?: string,
): PeerExecutionIdentityValidation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "execution_identity must be a non-null JSON object" };
  }
  const parsed = peerExecutionIdentitySchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, reason: `malformed execution_identity (${issue?.path?.join(".") || "root"}: ${issue?.message ?? "invalid"})` };
  }
  const data = parsed.data;
  const claimedAgentId = data.agent_id ?? data.agentId;
  if (!claimedAgentId) {
    return { ok: false, reason: "execution_identity missing explicit agent_id" };
  }
  if (data.agent_id && data.agentId && data.agent_id !== data.agentId) {
    return { ok: false, reason: "execution_identity has conflicting agent_id and agentId" };
  }
  if (expectedAgentId && claimedAgentId !== expectedAgentId) {
    return { ok: false, reason: `execution_identity agent_id (${claimedAgentId}) does not match selected agent (${expectedAgentId})` };
  }
  if (data.adapter === "hermes-native") {
    const missing: string[] = [];
    if (!(data.runtime_instance_id ?? data.runtimeInstanceId)) missing.push("runtime_instance_id");
    if (!data.provider) missing.push("provider");
    if (!data.model) missing.push("model");
    if (!(data.runtime_generation ?? data.runtimeGeneration) && !(data.provider_generation ?? data.providerGeneration)) {
      missing.push("runtime_generation/provider_generation");
    }
    if (missing.length > 0) {
      return { ok: false, reason: `hermes-native execution_identity missing required fields: ${missing.join(", ")}` };
    }
  }
  const canonical = canonicalizeExecutionIdentity(data as Record<string, unknown>);
  if (!canonical) {
    return { ok: false, reason: "execution_identity failed canonicalization" };
  }
  return { ok: true, ...canonical };
}

export type ExecutionIdentitySource =
  | "peer_acceptance"
  | "peer_replay"
  | "registry_snapshot"
  | "client_declared"
  | "legacy";

export interface ClientWorkerIdentityInput {
  harness: string;
  provider?: string;
  model: string;
  agentId?: string;
}

/**
 * Immutable canonical execution-environment identity snapshotted at dispatch
 * acceptance time. Never mutated by later registry re-registrations.
 */
export interface CanonicalExecutionIdentity {
  agentId: string;
  runtimeInstanceId?: string;
  adapter?: string;
  adapterGeneration?: string;
  adapterBuildId?: string;
  adapterContentSha256?: string;
  hermesVersion?: string;
  runtimeGeneration?: string;
  provider?: string;
  model?: string;
  providerGeneration?: string;
  providerConfigSha256?: string;
}

/**
 * Stable work-session execution affinity tuple. Deliberately EXCLUDES volatile
 * per-process `runtimeInstanceId` so an ordinary adapter process restart with
 * the same harness build and model/provider configuration preserves continuity,
 * while model, provider, harness, or generation drift is rejected fail-closed.
 */
export interface WorkerExecutionAffinity {
  agentId: string;
  adapter?: string;
  adapterGeneration?: string;
  adapterBuildId?: string;
  adapterContentSha256?: string;
  provider?: string;
  model?: string;
  runtimeGeneration?: string;
  providerGeneration?: string;
  providerConfigSha256?: string;
}

export interface RequiredWorkerExecutionAffinity extends WorkerExecutionAffinity {
  affinitySha256: string;
}

export interface WorkSessionExecutionBinding {
  workSessionId: string;
  bindingGeneration: number;
  agentId: string;
  adapter: string;
  adapterGeneration: string;
  adapterBuildId?: string;
  adapterContentSha256?: string;
  provider: string;
  model: string;
  providerGeneration?: string;
  providerConfigSha256?: string;
  runtimeGeneration?: string;
  hermesVersion?: string;
  sourceRunId: string;
  sourceAttemptNumber: number;
  sourceDispatchIdempotencyKey: string;
  affinityJson: string;
  affinitySha256: string;
  handoffTransferId?: string;
  previousAffinitySha256?: string;
  boundAt: string;
  updatedAt: string;
}

/**
 * Server-pinned identity of the coding worker that produced a submission.
 *
 * Authoritative metadata resolved by Kontrol from the immutable, hash-verified
 * dispatch attempt record (or marked explicitly as `legacy_run` when no valid
 * attempt snapshot exists). NEVER derived from WebUI model output, worker
 * prose, or a reviewer-supplied header.
 */
export interface WorkerExecutionIdentity {
  agentId: string;
  /** Display label only — never a routing key. */
  agentName: string;
  runtimeInstanceId?: string;
  adapter?: string;
  adapterGeneration?: string;
  adapterBuildId?: string;
  adapterContentSha256?: string;
  hermesVersion?: string;
  runtimeGeneration?: string;
  provider?: string;
  model?: string;
  providerGeneration?: string;
  providerConfigSha256?: string;
  runId: string;
  attemptNumber: number;
  dispatchIdempotencyKey?: string;
  executionIdentitySha256?: string;
  /** How the attempt's execution identity was attested. */
  executionIdentitySource?: ExecutionIdentitySource;
  /** Authoritative provenance: `dispatch_attempt` is hash-verified from the
   * pinned attempt; `client_declared` is declared by an externally-started
   * direct-MCP client; `legacy_run` indicates no valid pinned snapshot exists. */
  identitySource: "dispatch_attempt" | "client_declared" | "legacy_run";
}

function bounded(value: unknown, max = 200): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim().slice(0, max) : undefined;
}

function canonicalSortObject(value: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(value).sort((a, b) => a.localeCompare(b))) {
    const entry = value[key];
    if (entry !== undefined) out[key] = entry;
  }
  return out;
}

/**
 * Normalize either snake_case adapter `execution_identity` receipts or
 * camelCase `AdapterRuntimeMetadata` into a deterministic canonical JSON blob
 * and SHA-256 fingerprint.
 */
export function canonicalizeExecutionIdentity(
  raw: Record<string, unknown> | AdapterRuntimeMetadata | undefined,
  fallbackAgentId?: string,
): { identity: CanonicalExecutionIdentity; identityJson: string; identitySha256: string } | undefined {
  const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const agentId = bounded(source.agentId ?? source.agent_id ?? fallbackAgentId, 160);
  if (!agentId) return undefined;

  const identity: CanonicalExecutionIdentity = {
    agentId,
    runtimeInstanceId: bounded(source.runtimeInstanceId ?? source.runtime_instance_id, 160),
    adapter: bounded(source.adapter, 120),
    adapterGeneration: bounded(source.adapterGeneration ?? source.adapter_generation, 200),
    adapterBuildId: bounded(source.adapterBuildId ?? source.adapter_build_id, 200),
    adapterContentSha256: bounded(source.adapterContentSha256 ?? source.adapter_content_sha256, 128),
    hermesVersion: bounded(source.hermesVersion ?? source.hermes_version, 120),
    runtimeGeneration: bounded(source.runtimeGeneration ?? source.runtime_generation, 200),
    provider: bounded(source.provider, 120),
    model: bounded(source.model, 200),
    providerGeneration: bounded(source.providerGeneration ?? source.provider_generation, 200),
    providerConfigSha256: bounded(source.providerConfigSha256 ?? source.provider_config_sha256, 128),
  };

  const canonical = canonicalSortObject(identity as unknown as Record<string, string | undefined>);
  const identityJson = JSON.stringify(canonical);
  const identitySha256 = createHash("sha256").update(identityJson, "utf8").digest("hex");
  return { identity, identityJson, identitySha256 };
}

/**
 * Canonicalize the stable execution-affinity tuple (excluding volatile
 * `runtimeInstanceId`) and compute its deterministic SHA-256 digest.
 */
export function canonicalizeWorkerExecutionAffinity(
  raw: Partial<CanonicalExecutionIdentity> | Record<string, unknown> | undefined,
  fallbackAgentId?: string,
): { affinity: WorkerExecutionAffinity; affinityJson: string; affinitySha256: string } | undefined {
  const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const agentId = bounded(source.agentId ?? source.agent_id ?? fallbackAgentId, 160);
  if (!agentId) return undefined;

  const affinity: WorkerExecutionAffinity = {
    agentId,
    adapter: bounded(source.adapter, 120),
    adapterGeneration: bounded(source.adapterGeneration ?? source.adapter_generation, 200),
    adapterBuildId: bounded(source.adapterBuildId ?? source.adapter_build_id, 200),
    adapterContentSha256: bounded(source.adapterContentSha256 ?? source.adapter_content_sha256, 128),
    provider: bounded(source.provider, 120),
    model: bounded(source.model, 200),
    runtimeGeneration: bounded(source.runtimeGeneration ?? source.runtime_generation, 200),
    providerGeneration: bounded(source.providerGeneration ?? source.provider_generation, 200),
    providerConfigSha256: bounded(source.providerConfigSha256 ?? source.provider_config_sha256, 128),
  };

  const canonical = canonicalSortObject(affinity as unknown as Record<string, string | undefined>);
  const affinityJson = JSON.stringify(canonical);
  const affinitySha256 = createHash("sha256").update(affinityJson, "utf8").digest("hex");
  return { affinity, affinityJson, affinitySha256 };
}

export type LoopAffinityValidationResult =
  | { ok: true; affinity: WorkerExecutionAffinity; affinityJson: string; affinitySha256: string }
  | { ok: false; missing: string[]; reason: string };

/**
 * Validate that an execution identity is complete enough to bind a
 * reviewer-approved coding loop. Rejects legacy or incomplete identities so
 * missing harness/model/generation metadata never silently degrades into a
 * model-agnostic review loop.
 */
export function validateLoopExecutionAffinity(
  identity: Partial<CanonicalExecutionIdentity> | undefined,
  source?: ExecutionIdentitySource,
): LoopAffinityValidationResult {
  if (source === "legacy") {
    return {
      ok: false,
      missing: ["peer_acceptance"],
      reason: "Legacy execution identity cannot satisfy a loop-enabled work session.",
    };
  }
  if (!identity) {
    return {
      ok: false,
      missing: ["agentId", "adapter", "adapterGeneration", "provider", "model", "stableGeneration"],
      reason: "Execution identity is missing for loop-enabled work session.",
    };
  }
  const canonical = canonicalizeWorkerExecutionAffinity(identity);
  if (!canonical) {
    return {
      ok: false,
      missing: ["agentId"],
      reason: "Execution identity is missing agentId.",
    };
  }
  const { affinity } = canonical;
  const missing: string[] = [];
  if (!affinity.adapter) missing.push("adapter");
  if (!affinity.adapterGeneration) missing.push("adapterGeneration");
  if (!affinity.provider) missing.push("provider");
  if (!affinity.model) missing.push("model");
  const hasStableGen = Boolean(
    affinity.runtimeGeneration
    || affinity.providerGeneration
    || affinity.providerConfigSha256
    || affinity.adapterBuildId,
  );
  if (!hasStableGen) {
    missing.push("runtimeGeneration/providerGeneration");
  }
  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      reason: `Execution identity missing required loop-affinity fields: ${missing.join(", ")}`,
    };
  }
  return { ok: true, ...canonical };
}

export type AffinityComparisonResult =
  | { ok: true }
  | { ok: false; mismatches: string[]; reason: string };

/**
 * Compare an actual execution identity/affinity against a required loop
 * affinity. Volatile `runtimeInstanceId` is ignored; every stable harness,
 * provider, model, and generation field must match.
 */
export function compareWorkerExecutionAffinity(
  required: RequiredWorkerExecutionAffinity,
  actualRaw: Partial<CanonicalExecutionIdentity> | Record<string, unknown> | undefined,
): AffinityComparisonResult {
  const actualCanonical = canonicalizeWorkerExecutionAffinity(actualRaw);
  if (!actualCanonical) {
    return {
      ok: false,
      mismatches: ["missing_actual_identity"],
      reason: "Actual worker execution identity is missing or malformed.",
    };
  }
  const actual = actualCanonical.affinity;
  const mismatches: string[] = [];
  const check = (field: keyof WorkerExecutionAffinity) => {
    const reqVal = required[field];
    const actVal = actual[field];
    if (reqVal !== undefined && reqVal !== actVal) {
      mismatches.push(`${field}: expected=${reqVal} actual=${actVal ?? "missing"}`);
    }
  };
  check("agentId");
  check("adapter");
  check("adapterGeneration");
  check("adapterBuildId");
  check("adapterContentSha256");
  check("provider");
  check("model");
  check("runtimeGeneration");
  check("providerGeneration");
  check("providerConfigSha256");

  if (mismatches.length === 0 && required.affinitySha256 && actualCanonical.affinitySha256 !== required.affinitySha256) {
    mismatches.push(`affinitySha256: expected=${required.affinitySha256} actual=${actualCanonical.affinitySha256}`);
  }
  if (mismatches.length > 0) {
    return {
      ok: false,
      mismatches,
      reason: `Worker execution affinity mismatch (${mismatches.join("; ")})`,
    };
  }
  return { ok: true };
}

/** Serialize a RequiredWorkerExecutionAffinity to snake_case for authenticated adapter HTTP POST /runs. */
export function serializeRequiredAffinityForWire(
  required: RequiredWorkerExecutionAffinity,
): Record<string, string> {
  const out: Record<string, string> = {
    agent_id: required.agentId,
    affinity_sha256: required.affinitySha256,
  };
  if (required.adapter) out.adapter = required.adapter;
  if (required.adapterGeneration) out.adapter_generation = required.adapterGeneration;
  if (required.adapterBuildId) out.adapter_build_id = required.adapterBuildId;
  if (required.adapterContentSha256) out.adapter_content_sha256 = required.adapterContentSha256;
  if (required.provider) out.provider = required.provider;
  if (required.model) out.model = required.model;
  if (required.runtimeGeneration) out.runtime_generation = required.runtimeGeneration;
  if (required.providerGeneration) out.provider_generation = required.providerGeneration;
  if (required.providerConfigSha256) out.provider_config_sha256 = required.providerConfigSha256;
  return out;
}

export function parseExecutionIdentityJson(
  json: string | undefined,
): CanonicalExecutionIdentity | undefined {
  if (!json) return undefined;
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    return canonicalizeExecutionIdentity(parsed)?.identity;
  } catch {
    return undefined;
  }
}

export type VerifiedExecutionIdentityResult =
  | {
      ok: true;
      identity: CanonicalExecutionIdentity;
      identityJson: string;
      identitySha256: string;
      source: ExecutionIdentitySource;
    }
  | {
      ok: false;
      reason: "missing" | "corrupt_json" | "hash_mismatch" | "agent_id_mismatch";
    };

/**
 * Cryptographically verify a persisted dispatch attempt's execution identity:
 * parses JSON, recanonicalizes, recomputes SHA-256, and requires exact
 * equality with `attempt.executionIdentitySha256` (and `attempt.agentId` when
 * present). Corrupted or tampered rows fail closed.
 */
export function verifyExecutionIdentity(
  attempt: Pick<PersistentAcpDispatchAttempt, "agentId" | "executionIdentityJson" | "executionIdentitySha256" | "executionIdentitySource"> | undefined,
): VerifiedExecutionIdentityResult {
  if (!attempt?.executionIdentityJson || !attempt.executionIdentitySha256) {
    return { ok: false, reason: "missing" };
  }
  let parsedRaw: Record<string, unknown>;
  try {
    const decoded = JSON.parse(attempt.executionIdentityJson);
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      return { ok: false, reason: "corrupt_json" };
    }
    parsedRaw = decoded as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "corrupt_json" };
  }
  const canonical = canonicalizeExecutionIdentity(parsedRaw);
  if (!canonical) return { ok: false, reason: "corrupt_json" };
  if (canonical.identitySha256 !== attempt.executionIdentitySha256) {
    return { ok: false, reason: "hash_mismatch" };
  }
  if (attempt.agentId && canonical.identity.agentId !== attempt.agentId) {
    return { ok: false, reason: "agent_id_mismatch" };
  }
  return {
    ok: true,
    identity: canonical.identity,
    identityJson: canonical.identityJson,
    identitySha256: canonical.identitySha256,
    source: attempt.executionIdentitySource ?? "legacy",
  };
}

export function resolveWorkerExecutionIdentity(
  registry: Pick<AgentRegistryManager, "getLatestDispatchAttemptForRun" | "getDispatchAttemptByIdempotencyKey"> | undefined,
  run: PersistentAcpRun | undefined,
  explicitAttempt?: PersistentAcpDispatchAttempt,
): WorkerExecutionIdentity | undefined {
  if (!run) return undefined;
  const attempt = explicitAttempt ?? registry?.getLatestDispatchAttemptForRun?.(run.runId);
  const verified = verifyExecutionIdentity(attempt);
  const attemptNumber = Number.isSafeInteger(attempt?.attemptNumber ?? run.attemptNumber)
    && (attempt?.attemptNumber ?? run.attemptNumber) > 0
    ? (attempt?.attemptNumber ?? run.attemptNumber)
    : 1;

  if (attempt && verified.ok) {
    return {
      agentId: verified.identity.agentId,
      agentName: bounded(run.agentName, 120) ?? "",
      runtimeInstanceId: verified.identity.runtimeInstanceId,
      adapter: verified.identity.adapter,
      adapterGeneration: verified.identity.adapterGeneration,
      adapterBuildId: verified.identity.adapterBuildId,
      adapterContentSha256: verified.identity.adapterContentSha256,
      hermesVersion: verified.identity.hermesVersion,
      runtimeGeneration: verified.identity.runtimeGeneration,
      provider: verified.identity.provider,
      model: verified.identity.model,
      providerGeneration: verified.identity.providerGeneration,
      providerConfigSha256: verified.identity.providerConfigSha256,
      runId: bounded(run.runId, 160) ?? "",
      attemptNumber,
      dispatchIdempotencyKey: bounded(attempt.dispatchIdempotencyKey, 200),
      executionIdentitySha256: verified.identitySha256,
      executionIdentitySource: verified.source,
      identitySource: "dispatch_attempt",
    };
  }

  // Fail closed when a dispatch attempt exists with corrupted or tampered
  // identity data: NEVER silently downgrade integrity failure to `legacy_run`.
  if (attempt && !verified.ok && verified.reason !== "missing") {
    return undefined;
  }

  return {
    agentId: bounded(attempt?.agentId ?? run.agentId, 160) ?? "",
    agentName: bounded(run.agentName, 120) ?? "",
    runId: bounded(run.runId, 160) ?? "",
    attemptNumber,
    dispatchIdempotencyKey: bounded(attempt?.dispatchIdempotencyKey, 200),
    executionIdentitySha256: undefined,
    executionIdentitySource: "legacy",
    identitySource: "legacy_run",
  };
}
