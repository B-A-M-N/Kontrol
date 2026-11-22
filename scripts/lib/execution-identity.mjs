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
