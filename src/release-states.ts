/**
 * Release-state projection.
 *
 * Positive gates are credited only from candidate-bound evidence records
 * produced by existing authorities. Caller-supplied booleans are never
 * evidence. No new lifecycle store is introduced.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { LATEST_SCHEMA_VERSION } from "./db/migrations.js";
import { verifyArtifactContent } from "./release-integrity.js";
import { readBuildIdentity } from "./runtime-identity.js";
import { inspectDeploymentTransaction, servicePaths } from "./service.js";
import { resolveActiveGeneration } from "./deployment/active-generation.js";
import { loadRollbackCapsule } from "./deployment/rollback-capsule.js";

export type ReleaseState =
  | "INVALID"
  | "BUILT"
  | "VERIFIED"
  | "DEPLOYMENT_ELIGIBLE"
  | "DEPLOYED_UNQUALIFIED"
  | "OPERATIONALLY_QUALIFIED"
  | "PRODUCTION_ACCEPTED";

export interface CandidateEvidence {
  candidateBuildId: string;
  contentSha256: string;
}

export interface TestReportEvidence extends CandidateEvidence {
  status: "passed";
  sourceSha: string;
}

export interface ProviderPreflightEvidence extends CandidateEvidence {
  adapter: "hermes-agent";
  provider: string;
  model: string;
  providerConfigFingerprint: string;
  executionMode: string;
  outcome: "passed";
  observedAt: string;
}

export interface LiveRuntimeEvidence extends CandidateEvidence {
  buildId: string;
  toolSurfaceVersion: string;
  ready: boolean;
  identitySource: "authenticated_mcp";
}

export interface OperationalQualificationEvidence extends CandidateEvidence {
  qualified: boolean;
  statusSource: "authenticated_mcp";
  observedAt: string;
}

export interface ProductionAcceptanceEvidence extends CandidateEvidence {
  decision: "accepted";
  operatorAuthenticated: boolean;
  observedAt: string;
}

export interface RuntimePrerequisiteEvidence {
  schemaContractOk?: boolean;
}

export interface ReleaseEvidence {
  testReport?: TestReportEvidence;
  inference?: ProviderPreflightEvidence;
  liveRuntime?: LiveRuntimeEvidence;
  operationalQualification?: OperationalQualificationEvidence;
  productionAcceptance?: ProductionAcceptanceEvidence;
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
    activeSource?: string;
    deploymentId?: string;
    deploymentStatus?: string;
    rollbackAvailable: boolean;
    rollbackRecoversActive: boolean;
  };
}

function gate(blockers: string[]): ReleaseGate {
  return { ok: blockers.length === 0, blockers };
}

function bound<T extends CandidateEvidence>(
  evidence: T | undefined,
  buildId: string,
  digest: string,
  label: string,
  blockers: string[],
): T | undefined {
  if (!evidence) return undefined;
  if (evidence.candidateBuildId !== buildId || evidence.contentSha256 !== digest) {
    blockers.push(`${label} is bound to a different candidate (${evidence.candidateBuildId}/${evidence.contentSha256})`);
    return undefined;
  }
  return evidence;
}

export function projectReleaseState(input: {
  artifactPath: string;
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  runtimePrerequisites?: RuntimePrerequisiteEvidence;
  evidence?: ReleaseEvidence;
}): ReleaseStateReport {
  const { artifactPath, stateDir, env = process.env } = input;
  const evidence = input.evidence ?? {};
  const buildMeta = readBuildIdentity(join(artifactPath, "build-meta.json"));
  const buildId = buildMeta.buildId ?? "unknown";
  const digest = buildMeta.contentSha256 ?? "";

  const builtBlockers: string[] = [];
  if (!existsSync(join(artifactPath, "cli.js"))) builtBlockers.push("artifact cli.js is missing");
  if (!buildId || buildId === "unknown") builtBlockers.push("artifact build-meta.json has no buildId");
  if (!digest) builtBlockers.push("artifact build-meta.json has no contentSha256");
  if (buildMeta.gitDirty !== 0) builtBlockers.push(`candidate build provenance requires gitDirty=0 (got ${String(buildMeta.gitDirty)})`);
  if (!buildMeta.gitSha) builtBlockers.push("candidate build provenance has no gitSha");
  const built = gate(builtBlockers);

  const verifiedBlockers: string[] = [...builtBlockers];
  const content = verifyArtifactContent(artifactPath);
  if (!content.ok) verifiedBlockers.push(`artifact content verification failed: ${content.reason ?? "unknown reason"}`);
  if (content.buildId && buildId !== "unknown" && content.buildId !== buildId) {
    verifiedBlockers.push("verified content buildId disagrees with build metadata");
  }
  if (buildMeta.schemaVersion === undefined || buildMeta.schemaVersion !== LATEST_SCHEMA_VERSION) {
    verifiedBlockers.push(`candidate schema ${String(buildMeta.schemaVersion)} is not the canonical schema ${LATEST_SCHEMA_VERSION}`);
  }
  const testReport = bound(evidence.testReport, buildId, digest, "test report", verifiedBlockers);
  if (!testReport) verifiedBlockers.push("no candidate-bound passing test report");
  else if (testReport.status !== "passed") verifiedBlockers.push("candidate test report is not passing");
  else if (!testReport.sourceSha || testReport.sourceSha !== buildMeta.gitSha) {
    verifiedBlockers.push("test report source SHA does not match candidate provenance");
  }
  const verified = gate(verifiedBlockers);

  const paths = servicePaths(env);
  const effectivePaths = stateDir ? { ...paths, stateDir } : paths;
  const transaction = inspectDeploymentTransaction(effectivePaths);
  const active = resolveActiveGeneration({ stateDir, env });
  const activeSource = active?.source;
  const installedBuildId = active?.buildId;
  const runningSource = activeSource === "live_systemd" || activeSource === "live_runtime";

  const liveRuntime = bound(evidence.liveRuntime, buildId, digest, "live runtime identity", []);
  const deployed = Boolean(
    runningSource
    && installedBuildId === buildId
    && liveRuntime?.buildId === buildId
    && liveRuntime.ready === true
    && liveRuntime.identitySource === "authenticated_mcp",
  );

  const eligibleBlockers: string[] = [...verifiedBlockers];
  if (transaction.lockHeld) eligibleBlockers.push("deployment lock is held; wait for the active transaction to settle");
  if (transaction.status === "in_progress") eligibleBlockers.push("deployment transaction is still in progress");
  if (transaction.status === "rollback_failed") eligibleBlockers.push("prior deployment rollback failed; recovery must be established first");

  let rollbackAvailable = false;
  let rollbackRecoversActive = false;
  if (transaction.deploymentId) {
    try {
      const capsule = loadRollbackCapsule(effectivePaths, transaction.deploymentId);
      rollbackAvailable = Boolean(capsule.manifest.previous?.buildId);
      rollbackRecoversActive = Boolean(
        installedBuildId
        && capsule.manifest.previous?.buildId === installedBuildId
        && capsule.manifest.previous?.artifactPath === active?.artifactPath,
      );
    } catch (error) {
      eligibleBlockers.push(`rollback capsule unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    eligibleBlockers.push("no deployment transaction/rollback authority is recorded for this state directory");
  }
  if (!rollbackRecoversActive) {
    eligibleBlockers.push("rollback capsule does not recover the currently active release");
  }

  if (input.runtimePrerequisites?.schemaContractOk === false) eligibleBlockers.push("schema contract check failed");
  const inference = bound(evidence.inference, buildId, digest, "inference preflight", eligibleBlockers);
  if (!inference) eligibleBlockers.push("no candidate-bound Hermes inference preflight evidence");
  else if (inference.outcome !== "passed" || inference.adapter !== "hermes-agent") {
    eligibleBlockers.push("inference preflight did not pass through the Hermes adapter");
  }
  const deploymentEligible = gate(eligibleBlockers);

  const qualificationEvidence = bound(
    evidence.operationalQualification,
    buildId,
    digest,
    "operational qualification",
    [],
  );
  const operationalQualified = Boolean(
    deployed
    && qualificationEvidence?.qualified === true
    && qualificationEvidence.statusSource === "authenticated_mcp",
  );
  const acceptanceEvidence = bound(
    evidence.productionAcceptance,
    buildId,
    digest,
    "production acceptance",
    [],
  );
  const productionAccepted = Boolean(
    operationalQualified
    && acceptanceEvidence?.decision === "accepted"
    && acceptanceEvidence.operatorAuthenticated === true,
  );

  let state: ReleaseState = "INVALID";
  if (!built.ok) state = "INVALID";
  else if (productionAccepted) state = "PRODUCTION_ACCEPTED";
  else if (operationalQualified) state = "OPERATIONALLY_QUALIFIED";
  else if (deployed) state = "DEPLOYED_UNQUALIFIED";
  else if (deploymentEligible.ok) state = "DEPLOYMENT_ELIGIBLE";
  else if (verified.ok) state = "VERIFIED";
  else state = "BUILT";

  return {
    candidateBuildId: buildId,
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
      activeBuildId: installedBuildId,
      activeSource,
      deploymentId: transaction.deploymentId,
      deploymentStatus: transaction.status,
      rollbackAvailable,
      rollbackRecoversActive,
    },
  };
}
