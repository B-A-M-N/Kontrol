// K-REV-041: operator-controlled deployment-profile manifest loader.
//
// Both scheduled and manually dispatched CI qualification workflows resolve
// their deployment subject strictly through this manifest. Arbitrary service
// names or host paths cannot be injected via workflow inputs.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertConsistentOperationalProfileContract,
  resolveContractRequiredQualificationKinds,
} from "./operational-capability-contract.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const DEFAULT_PROFILES_MANIFEST_PATH = join(root, "deploy", "qualification", "deployment-profiles.json");
const ALLOWED_ENVIRONMENTS = new Set(["production", "qualification"]);
const SERVICE_NAME_PATTERN = /^kontrol[a-z0-9.-]*\.service$/;

function expandDeclaredPath(template, env = process.env) {
  if (typeof template !== "string" || !template.trim()) {
    throw new Error("deployment profile path template must be a non-empty string");
  }
  const home = env.HOME || homedir();
  const xdgDataHome = env.XDG_DATA_HOME || join(home, ".local", "share");
  const expanded = template
    .replaceAll("${XDG_DATA_HOME:-${HOME}/.local/share}", xdgDataHome)
    .replaceAll("${XDG_DATA_HOME}", xdgDataHome)
    .replaceAll("${HOME}", home);
  if (expanded.includes("${")) {
    throw new Error(`deployment profile path contains unsupported variable expansion: ${template}`);
  }
  return resolve(expanded);
}

export function loadDeploymentProfilesManifest(manifestPath = DEFAULT_PROFILES_MANIFEST_PATH) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read deployment-profiles manifest at ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (raw?.kind !== "kontrol-deployment-profiles" || raw?.schemaVersion !== 1 || !raw.profiles || typeof raw.profiles !== "object") {
    throw new Error(`Invalid deployment-profiles manifest at ${manifestPath}`);
  }
  return raw;
}

export function resolveDeploymentProfile(profileId, {
  manifestPath = DEFAULT_PROFILES_MANIFEST_PATH,
  env = process.env,
} = {}) {
  const normalized = typeof profileId === "string" ? profileId.trim() : "";
  if (!normalized || !/^[a-z0-9][a-z0-9_-]*$/.test(normalized)) {
    throw new Error(`Invalid deployment profile ID: ${JSON.stringify(profileId)}`);
  }
  const manifest = loadDeploymentProfilesManifest(manifestPath);
  const entry = manifest.profiles[normalized];
  if (!entry || typeof entry !== "object") {
    const allowed = Object.keys(manifest.profiles).sort().join(", ");
    throw new Error(`Unknown deployment profile "${normalized}" (declared profiles: ${allowed})`);
  }
  if (entry.profileId !== normalized) {
    throw new Error(`Deployment profile key "${normalized}" disagrees with entry.profileId "${entry.profileId}"`);
  }
  if (!ALLOWED_ENVIRONMENTS.has(entry.environment)) {
    throw new Error(`Deployment profile "${normalized}" has unsupported environment "${entry.environment}"`);
  }
  if (typeof entry.serviceName !== "string" || !SERVICE_NAME_PATTERN.test(entry.serviceName)) {
    throw new Error(`Deployment profile "${normalized}" has invalid serviceName "${entry.serviceName}"`);
  }
  if (entry.serviceName === "kontrol-core.service" && normalized !== "production") {
    throw new Error(`Deployment profile "${normalized}" may not alias production unit kontrol-core.service`);
  }
  if (!Array.isArray(entry.authorizedRunnerLabels) || entry.authorizedRunnerLabels.length === 0) {
    throw new Error(`Deployment profile "${normalized}" must declare authorizedRunnerLabels`);
  }
  const opRaw = entry.operationalContract ?? {
    deploymentProfile: entry.environment === "qualification" ? "isolated_qualification" : "workspace_only",
    requiredCapabilities: [],
    requireAgentMessageReceipt: false,
    requirePersistentReviewLoop: false,
  };
  assertConsistentOperationalProfileContract({
    deploymentProfile: opRaw.deploymentProfile,
    requireAgentMessageReceipt: opRaw.requireAgentMessageReceipt,
    requirePersistentReviewLoop: opRaw.requirePersistentReviewLoop,
  });
  const normalizedCapabilities = [...new Set(
    (Array.isArray(opRaw.requiredCapabilities) ? opRaw.requiredCapabilities : [])
      .filter((c) => typeof c === "string" && c.trim().length > 0)
      .map((c) => c.trim().toLowerCase()),
  )].sort();
  const effectiveRequireAgentMessageReceipt = opRaw.deploymentProfile === "native_orchestration"
    ? true
    : opRaw.requireAgentMessageReceipt === true;
  const effectiveRequirePersistentReviewLoop = opRaw.deploymentProfile === "native_orchestration"
    ? true
    : opRaw.requirePersistentReviewLoop === true;
  const requiredKinds = resolveContractRequiredQualificationKinds({
    deploymentProfile: opRaw.deploymentProfile,
    requiredCapabilities: normalizedCapabilities,
    requireAgentMessageReceipt: effectiveRequireAgentMessageReceipt,
    requirePersistentReviewLoop: effectiveRequirePersistentReviewLoop,
    strictDeclaration: true,
  });
  const operationalContractPayload = {
    profileId: entry.profileId,
    environment: entry.environment,
    deploymentProfile: opRaw.deploymentProfile,
    requiredCapabilities: normalizedCapabilities,
    requireAgentMessageReceipt: effectiveRequireAgentMessageReceipt,
    requirePersistentReviewLoop: effectiveRequirePersistentReviewLoop,
    requiredKinds,
  };
  const contractDigest = createHash("sha256")
    .update(JSON.stringify(operationalContractPayload))
    .digest("hex");
  return {
    profileId: entry.profileId,
    environment: entry.environment,
    serviceName: entry.serviceName,
    stateDirectory: expandDeclaredPath(entry.stateDirectory, env),
    serviceDataDirectory: expandDeclaredPath(entry.serviceDataDirectory, env),
    authorizedRunnerLabels: [...entry.authorizedRunnerLabels],
    operationalContract: {
      ...operationalContractPayload,
      contractDigest,
    },
  };
}

export function resolveOperationalContract(profileId, options = {}) {
  return resolveDeploymentProfile(profileId, options).operationalContract;
}
