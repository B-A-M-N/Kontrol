/**
 * Provider credential resolution and projection for Hermes workers (K-150-001).
 *
 * A Hermes work session runs with a per-session `HERMES_HOME` projection that
 * deliberately excludes `.env`, and the adapter's child environment is filtered.
 * A provider that needs an API key therefore never receives it implicitly.
 *
 * This module is the ONE place that resolves a provider-specific credential from
 * an authorized source and projects exactly that single variable into a child
 * environment. It never copies `.env` wholesale, never widens the environment
 * denylist, and never returns or logs a value except to the launch environment.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export class ProviderCredentialUnavailableError extends Error {
  constructor(provider, envVar) {
    super(`Inference provider '${provider}' has no usable credential (${envVar} is not available from an authorized source).`);
    this.name = "ProviderCredentialUnavailableError";
    this.code = "provider_credential_unavailable";
    this.provider = provider;
    this.envVar = envVar;
  }
}

/** Providers whose inference requires one explicit credential variable. */
export const PROVIDER_CREDENTIAL_CONTRACTS = Object.freeze({
  "opencode-go": Object.freeze({ envVar: "OPENCODE_GO_API_KEY" }),
  "openrouter": Object.freeze({ envVar: "OPENROUTER_API_KEY" }),
  "openai": Object.freeze({ envVar: "OPENAI_API_KEY" }),
  "custom": Object.freeze({ envVar: "OPENAI_API_KEY" }),
  "nvidia": Object.freeze({ envVar: "NVIDIA_API_KEY" }),
});

/** Providers whose authentication is delegated and require no environment credential. */
export const DELEGATED_CREDENTIAL_PROVIDERS = Object.freeze(new Set(["chatgpt", "webui", "connector"]));

/**
 * K-151-001: split non-sensitive environment from protected credential material.
 * Protected values are NEVER returned in the public environment or in argv.
 */
export function resolveProviderCredentialGrant({ provider, executionMode, source }) {
  const contract = provider ? PROVIDER_CREDENTIAL_CONTRACTS[provider] : undefined;
  if (!contract || executionMode === "read_only_no_network") {
    return { publicEnvironment: {}, protectedCredentials: [] };
  }
  const value = source.get(contract.envVar);
  if (!value || value.trim().length === 0) throw new ProviderCredentialUnavailableError(provider, contract.envVar);
  return {
    publicEnvironment: {},
    protectedCredentials: [{ envVar: contract.envVar, value }],
  };
}

/** Read exactly one NAME=value entry from a dotenv file; every other line is ignored. */
const DOTENV_MAX_BYTES = 64 * 1024;

/** Read exactly one NAME=value entry from a dotenv file through a validated descriptor. */
export function readNamedDotenvValue(path, name) {
  if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(name)) return undefined;
  let fd;
  try {
    // O_NOFOLLOW closes the lstat/read TOCTOU window on POSIX; fall back to
    // lstatSync on platforms (win32) where constants.O_NOFOLLOW is unavailable.
    const hasNoFollow = typeof constants.O_NOFOLLOW === "number" && constants.O_NOFOLLOW !== 0;
    if (!hasNoFollow && lstatSync(path).isSymbolicLink()) return undefined;
    fd = openSync(path, constants.O_RDONLY | (hasNoFollow ? constants.O_NOFOLLOW : 0));
    const info = fstatSync(fd);
    if (!info.isFile()) return undefined;
    if (process.getuid && info.uid !== process.getuid()) return undefined;
    if (process.platform !== "win32" && (info.mode & 0o077)) return undefined;
    if (info.size > DOTENV_MAX_BYTES) return undefined;
    const buffer = Buffer.alloc(info.size + 1);
    const read = readSync(fd, buffer, 0, info.size, 0);
    for (const rawLine of buffer.subarray(0, read).toString("utf8").split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/.exec(rawLine);
      if (!match || match[1] !== name) continue;
      let value = match[2].trim();
      if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      return value.trim().length > 0 ? value : undefined;
    }
  } catch {
    return undefined;
  } finally {
    if (typeof fd === "number") closeSync(fd);
  }
  return undefined;
}

/**
 * Authorized credential source: the adapter's own service environment first,
 * then the operator's Hermes credential store (`<operator HERMES_HOME>/.env`).
 * Only the requested variable name is ever read.
 */
export function createProviderCredentialSource({ env = process.env, operatorHermesHome } = {}) {
  const home = resolve(operatorHermesHome || env.KONTROL_HERMES_PROFILE_HOME || env.HERMES_HOME || join(homedir(), ".hermes"));
  const dotenvPath = join(home, ".env");
  return {
    get(name) {
      const fromEnv = env[name];
      if (typeof fromEnv === "string" && fromEnv.trim().length > 0) return fromEnv;
      return readNamedDotenvValue(dotenvPath, name);
    },
  };
}

/** Presence-only inspection (never returns the value). */
export function inspectProviderCredential({ provider, source }) {
  if (!provider) {
    return {
      providerConfigured: false,
      credentialRequired: false,
      credentialAvailable: false,
      credentialContract: "unknown",
      blockerCode: "provider_not_configured",
    };
  }
  const contract = PROVIDER_CREDENTIAL_CONTRACTS[provider];
  if (!contract) {
    const delegated = DELEGATED_CREDENTIAL_PROVIDERS.has(provider);
    return {
      providerConfigured: true,
      credentialRequired: false,
      credentialAvailable: delegated,
      credentialContract: delegated ? "delegated" : "unknown",
      ...(delegated ? {} : { blockerCode: "provider_credential_contract_unknown" }),
    };
  }
  const available = Boolean(source.get(contract.envVar)?.trim());
  return {
    providerConfigured: true,
    credentialRequired: true,
    credentialAvailable: available,
    credentialContract: "environment",
    ...(available ? {} : { blockerCode: "provider_credential_unavailable" }),
  };
}

/**
 * Environment projection shared by ordinary and confined launches.
 * `executionMode: "read_only_no_network"` cannot perform inference, so it receives nothing.
 */
export function resolveProviderCredentialEnvironment({ provider, executionMode, source }) {
  const grant = resolveProviderCredentialGrant({ provider, executionMode, source });
  return {
    ...grant.publicEnvironment,
    ...Object.fromEntries(grant.protectedCredentials.map((entry) => [entry.envVar, entry.value])),
  };
}

/** Typed worker readiness dimensions (transport health is not model usability). */
export function buildWorkerReadiness({ transportReady, runtimeReady, credential, inferenceVerified = false }) {
  const providerConfigured = credential.providerConfigured;
  const credentialAvailable = credential.credentialAvailable;
  const credentialContract = credential.credentialContract ?? "unknown";
  const blockerCode = !transportReady
    ? "transport_not_ready"
    : !runtimeReady
      ? "runtime_not_ready"
      : !providerConfigured
        ? "provider_not_configured"
        : credentialContract === "unknown"
          ? "provider_credential_contract_unknown"
          : credential.credentialRequired && !credentialAvailable
            ? "provider_credential_unavailable"
            : undefined;
  return {
    transportReady,
    runtimeReady,
    providerConfigured,
    credentialRequired: credential.credentialRequired,
    credentialAvailable,
    credentialContract,
    inferenceVerified,
    dispatchable: blockerCode === undefined,
    ...(blockerCode ? { blockerCode } : {}),
  };
}
