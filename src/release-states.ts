/**
 * Release-state projection.
 *
 * Deployment eligibility and operational qualification are deliberately
 * separate: a candidate can be verified and eligible for an authorized
 * qualification deployment before any postdeployment receipt exists.
 * No new lifecycle store is introduced — every input comes from the existing
 * artifact, deployment, active-generation and qualification authorities.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LATEST_SCHEMA_VERSION } from "./db/migrations.js";
import { verifyArtifactContent } from "./release-integrity.js";
import { readBuildIdentity } from "./runtime-identity.js";
import { inspectDeploymentTransaction, servicePaths } from "./service.js";
import { resolveActiveGeneration } from "./deployment/active-generation.js";
import { loadRollbackCapsule } from "./deployment/rollback-capsule.js";

export type ReleaseState =
  | "BUILT"
  | "VERIFIED"
  | "DEPLOYMENT_ELIGIBLE"
  | "DEPLOYED_UNQUALIFIED"
  | "OPERATIONALLY_QUALIFIED"
  | "PRODUCTION_ACCEPTED";

export interface RuntimePrerequisiteEvidence {
  schemaContractOk?: boolean;
  /** Typed readiness blockers from the candidate-local provider preflight. */
  blockerCodes?: readonly string[];
  inferenceVerified?: boolean;
}

export interface ReleaseGate {
  ok: boolean;
  blockers: string[];
}

export interface ReleaseStateReport {
  candidateBuildId: string;
  artifactPath: string;
  state: ReleaseState;
  gates: {
    built: ReleaseGate;
    verified: ReleaseGate;
    deploymentEligible: ReleaseGate;
    deployed: boolean;
    operationalQualified: boolean;
    productionAccepted: boolean;
  };
  evidence: {
    gitSha?: string;
    gitDirty?: number;
    contentSha256?: string;
    schemaVersion?: number;
    activeBuildId?: string;
    deploymentId?: string;
    deploymentStatus?: string;
    rollbackAvailable: boolean;
  };
}

function gate(blockers: string[]): ReleaseGate {
  return { ok: blockers.length === 0, blockers };
}

export function projectReleaseState(input: {
  artifactPath: string;
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  runtimePrerequisites?: RuntimePrerequisiteEvidence;
  operationalQualified?: boolean;
  productionAccepted?: boolean;
}): ReleaseStateReport {
  const { artifactPath, stateDir, env = process.env } = input;
  const buildMeta = readBuildIdentity(join(artifactPath, "build-meta.json"));

  const builtBlockers: string[] = [];
  if (!existsSync(join(artifactPath, "cli.js"))) builtBlockers.push("artifact cli.js is missing");
  if (!buildMeta.buildId) builtBlockers.push("artifact build-meta.json has no buildId");
  if (!buildMeta.contentSha256) builtBlockers.push("artifact build-meta.json has no contentSha256");
  if (buildMeta.gitDirty !== undefined && buildMeta.gitDirty !== 0) {
    builtBlockers.push(`candidate was built from a dirty source tree (${buildMeta.gitDirty} paths)`);
  }
  const built = gate(builtBlockers);

  const verifiedBlockers: string[] = [];
  const content = verifyArtifactContent(artifactPath);
  if (!content.ok) verifiedBlockers.push(`artifact content verification failed: ${content.reason ?? "unknown reason"}`);
  if (content.buildId && buildMeta.buildId && content.buildId !== buildMeta.buildId) {
    verifiedBlockers.push("verified content buildId disagrees with build metadata");
  }
  if (buildMeta.schemaVersion !== undefined && buildMeta.schemaVersion !== LATEST_SCHEMA_VERSION) {
    verifiedBlockers.push(`candidate schema ${buildMeta.schemaVersion} differs from canonical schema ${LATEST_SCHEMA_VERSION}`);
  }
  const verified = gate([...builtBlockers, ...verifiedBlockers]);

  const paths = servicePaths(env);
  const effectivePaths = stateDir ? { ...paths, stateDir } : paths;
  const transaction = inspectDeploymentTransaction(effectivePaths);
  const active = resolveActiveGeneration({ stateDir, env });
  const deployed = Boolean(buildMeta.buildId && active?.buildId === buildMeta.buildId);

  const eligibleBlockers: string[] = [...verifiedBlockers];
  if (transaction.lockHeld) eligibleBlockers.push("deployment lock is held; wait for the active transaction to settle");
  if (transaction.status === "in_progress") eligibleBlockers.push("deployment transaction is still in progress");
  if (transaction.status === "rollback_failed") eligibleBlockers.push("prior deployment rollback failed; recovery must be established first");

  let rollbackAvailable = false;
  if (transaction.deploymentId) {
    try {
      const capsule = loadRollbackCapsule(effectivePaths, transaction.deploymentId);
      rollbackAvailable = Boolean(capsule.manifest.previous?.buildId);
    } catch (error) {
      eligibleBlockers.push(`rollback capsule unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    eligibleBlockers.push("no deployment transaction/rollback authority is recorded for this state directory");
  }

  const prereq = input.runtimePrerequisites ?? {};
  if (prereq.schemaContractOk === false) eligibleBlockers.push("schema contract check failed");
  for (const code of prereq.blockerCodes ?? []) {
    eligibleBlockers.push(`runtime prerequisite blocker: ${code}`);
  }
  if (prereq.inferenceVerified !== true) {
    eligibleBlockers.push("candidate-local Hermes inference preflight has not established inferenceVerified=true");
  }
  const deploymentEligible = gate([...builtBlockers, ...eligibleBlockers]);

  const operationalQualified = deployed && input.operationalQualified === true;
  const productionAccepted = operationalQualified && input.productionAccepted === true;

  let state: ReleaseState = "BUILT";
  if (productionAccepted) state = "PRODUCTION_ACCEPTED";
  else if (operationalQualified) state = "OPERATIONALLY_QUALIFIED";
  else if (deployed) state = "DEPLOYED_UNQUALIFIED";
  else if (deploymentEligible.ok) state = "DEPLOYMENT_ELIGIBLE";
  else if (verified.ok) state = "VERIFIED";

  return {
    candidateBuildId: buildMeta.buildId ?? "unknown",
    artifactPath,
    state,
    gates: {
      built,
      verified,
      deploymentEligible,
      deployed,
      operationalQualified,
      productionAccepted,
    },
    evidence: {
      gitSha: buildMeta.gitSha,
      gitDirty: buildMeta.gitDirty,
      contentSha256: buildMeta.contentSha256 ?? content.contentSha256,
      schemaVersion: buildMeta.schemaVersion,
      activeBuildId: active?.buildId,
      deploymentId: transaction.deploymentId,
      deploymentStatus: transaction.status,
      rollbackAvailable,
    },
  };
}
