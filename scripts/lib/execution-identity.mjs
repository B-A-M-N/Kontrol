import { createHash } from "node:crypto";

function bounded(value, max = 200) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim().slice(0, max) : undefined;
}

function canonicalSortObject(value) {
  const out = {};
  for (const key of Object.keys(value).sort((a, b) => a.localeCompare(b))) {
    const entry = value[key];
    if (entry !== undefined) out[key] = entry;
  }
  return out;
}

/**
 * Shared pure-JS canonicalizer used identically by both the TypeScript Kontrol
 * server and shipped JavaScript adapters (Hermes, CRUSH) so adapter-issued v2
 * worker tokens and server-pinned dispatch attempts always compute the exact
 * same camelCase canonical JSON and SHA-256 fingerprint.
 */
export function canonicalizeExecutionIdentity(raw, fallbackAgentId) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const agentId = bounded(source.agentId ?? source.agent_id ?? fallbackAgentId, 160);
  if (!agentId) return undefined;

  const identity = {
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

  const canonical = canonicalSortObject(identity);
  const identityJson = JSON.stringify(canonical);
  const identitySha256 = createHash("sha256").update(identityJson, "utf8").digest("hex");
  return { identity, identityJson, identitySha256 };
}

/**
 * Canonicalize the stable execution-affinity tuple (excluding volatile
 * `runtimeInstanceId`) identically to Kontrol's TypeScript authority.
 */
export function canonicalizeWorkerExecutionAffinity(raw, fallbackAgentId) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const agentId = bounded(source.agentId ?? source.agent_id ?? fallbackAgentId, 160);
  if (!agentId) return undefined;

  const affinity = {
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

  const canonical = canonicalSortObject(affinity);
  const affinityJson = JSON.stringify(canonical);
  const affinitySha256 = createHash("sha256").update(affinityJson, "utf8").digest("hex");
  return { affinity, affinityJson, affinitySha256 };
}

/**
 * Pre-launch adapter check comparing Kontrol's `required_execution_affinity`
 * against the adapter's locally resolved execution identity. Volatile
 * `runtimeInstanceId` is ignored; every stable field required by Kontrol must
 * match before launching a continuation turn.
 */
export function checkRequiredExecutionAffinity(requiredRaw, actualRaw) {
  if (!requiredRaw || typeof requiredRaw !== "object" || Array.isArray(requiredRaw)) {
    return { ok: true };
  }
  const req = canonicalizeWorkerExecutionAffinity(requiredRaw);
  const act = canonicalizeWorkerExecutionAffinity(actualRaw);
  if (!req) {
    return { ok: false, mismatches: ["malformed_required_affinity"], reason: "Required execution affinity is malformed." };
  }
  if (!act) {
    return { ok: false, mismatches: ["missing_actual_identity"], reason: "Adapter could not resolve its own execution identity." };
  }
  const mismatches = [];
  for (const field of [
    "agentId",
    "adapter",
    "adapterGeneration",
    "adapterBuildId",
    "adapterContentSha256",
    "provider",
    "model",
    "runtimeGeneration",
    "providerGeneration",
    "providerConfigSha256",
  ]) {
    if (req.affinity[field] !== undefined && req.affinity[field] !== act.affinity[field]) {
      mismatches.push(`${field}: required=${req.affinity[field]} actual=${act.affinity[field] ?? "missing"}`);
    }
  }
  const reqSha = bounded(requiredRaw.affinitySha256 ?? requiredRaw.affinity_sha256, 128);
  if (mismatches.length === 0 && reqSha && reqSha !== act.affinitySha256) {
    mismatches.push(`affinitySha256: required=${reqSha} actual=${act.affinitySha256}`);
  }
  if (mismatches.length > 0) {
    return {
      ok: false,
      mismatches,
      reason: `Adapter execution identity does not match required loop affinity (${mismatches.join("; ")})`,
    };
  }
  return { ok: true, affinitySha256: act.affinitySha256 };
}
