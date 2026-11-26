/** Authenticated candidate-bound release evidence readers and writers. */
import { join } from "node:path";
import {
  readEvidenceEnvelope,
  signEvidence,
  verifyEvidence,
  writeEvidenceAtomic,
  type EvidenceEnvelope,
} from "./evidence-envelope.js";
import { readBuildIdentity } from "./runtime-identity.js";
import { resolveActiveGeneration } from "./deployment/active-generation.js";
import { runQualifyStatus } from "./cli/qualification/status.js";
import type {
  DeploymentAdmissionEvidence,
  LiveRuntimeEvidence,
  OperationalQualificationEvidence,
  ProductionAcceptanceEvidence,
  ProviderPreflightEvidence,
  ReleaseEvidence,
  TestReportEvidence,
} from "./release-states.js";

export function qualificationEvidenceDir(stateDir: string): string {
  return join(stateDir, "qualification");
}

export function providerPreflightEvidencePath(stateDir: string, buildId: string): string {
  return join(qualificationEvidenceDir(stateDir), `provider-preflight-${buildId}.json`);
}

export function candidateTestReportEvidencePath(stateDir: string, buildId: string): string {
  return join(qualificationEvidenceDir(stateDir), `test-report-${buildId}.json`);
}

export function productionAcceptanceEvidencePath(stateDir: string, buildId: string): string {
  return join(qualificationEvidenceDir(stateDir), `production-acceptance-${buildId}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function validateTestReport(value: unknown): value is TestReportEvidence {
  const v = value as Partial<TestReportEvidence> | undefined;
  return Boolean(v && v.status === "passed" && typeof v.sourceSha === "string" && v.sourceSha.length > 0
    && typeof v.testManifestSha256 === "string" && /^[a-f0-9]{64}$/.test(v.testManifestSha256)
    && v.candidateBuildId && v.contentSha256);
}

function validateInference(value: unknown): value is ProviderPreflightEvidence {
  const v = value as Partial<ProviderPreflightEvidence> | undefined;
  return Boolean(v && v.outcome === "passed" && v.adapter === "hermes-agent"
    && typeof v.provider === "string" && v.provider.length > 0
    && typeof v.model === "string" && v.model.length > 0
    && typeof v.providerConfigFingerprint === "string" && v.providerConfigFingerprint.length > 0
    && typeof v.executionMode === "string" && typeof v.observedAt === "string"
    && v.candidateBuildId && v.contentSha256);
}

function readSealed<T>(
  stateDir: string,
  path: string,
  producer: string,
  buildId: string,
  digest: string,
  validate: (value: unknown) => value is T,
): EvidenceEnvelope<T> | undefined {
  const envelope = readEvidenceEnvelope<T>(path);
  if (!envelope || envelope.producer !== producer
    || envelope.candidateBuildId !== buildId || envelope.contentSha256 !== digest) return undefined;
  const payload = verifyEvidence(stateDir, envelope);
  return payload && validate(payload) ? envelope : undefined;
}

function seal<T>(
  stateDir: string,
  producer: string,
  executionId: string,
  buildId: string,
  digest: string,
  payload: T,
): EvidenceEnvelope<T> {
  return signEvidence(stateDir, {
    producer,
    candidateBuildId: buildId,
    contentSha256: digest,
    executionId,
    observedAt: new Date().toISOString(),
    payload,
  });
}

export function writeTestReportEvidence(input: {
  stateDir: string;
  buildId: string;
  contentSha256: string;
  executionId: string;
  report: TestReportEvidence;
}): void {
  writeEvidenceAtomic(
    candidateTestReportEvidencePath(input.stateDir, input.buildId),
    seal(input.stateDir, "test-manifest", input.executionId, input.buildId, input.contentSha256, input.report),
  );
}

export function writeInferenceEvidence(input: {
  stateDir: string;
  buildId: string;
  contentSha256: string;
  executionId: string;
  evidence: ProviderPreflightEvidence;
}): void {
  writeEvidenceAtomic(
    providerPreflightEvidencePath(input.stateDir, input.buildId),
    seal(input.stateDir, "hermes-provider-preflight", input.executionId, input.buildId, input.contentSha256, input.evidence),
  );
}

export function writeProductionAcceptanceEvidence(input: {
  stateDir: string;
  buildId: string;
  contentSha256: string;
  executionId: string;
  evidence: ProductionAcceptanceEvidence;
}): void {
  writeEvidenceAtomic(
    productionAcceptanceEvidencePath(input.stateDir, input.buildId),
    seal(input.stateDir, "operator-acceptance", input.executionId, input.buildId, input.contentSha256, input.evidence),
  );
}

export function writeDeploymentAdmissionEvidence(input: {
  stateDir: string;
  buildId: string;
  contentSha256: string;
  executionId: string;
  evidence: DeploymentAdmissionEvidence;
}): void {
  writeEvidenceAtomic(
    join(qualificationEvidenceDir(input.stateDir), `deployment-admission-${input.buildId}.json`),
    seal(input.stateDir, "deployment-admission", input.executionId, input.buildId, input.contentSha256, input.evidence),
  );
}

export function readProductionAcceptanceEvidence(
  stateDir: string,
  buildId: string,
  digest: string,
): EvidenceEnvelope<ProductionAcceptanceEvidence> | undefined {
  const isAcceptance = (value: unknown): value is ProductionAcceptanceEvidence => {
    const v = value as Partial<ProductionAcceptanceEvidence> | undefined;
    return Boolean(v && v.decision === "accepted" && v.operatorAuthenticated === true
      && typeof v.observedAt === "string" && v.candidateBuildId === buildId && v.contentSha256 === digest);
  };
  return readSealed(
    stateDir,
    productionAcceptanceEvidencePath(stateDir, buildId),
    "operator-acceptance",
    buildId,
    digest,
    isAcceptance,
  );
}

export function readDeploymentAdmissionEvidence(
  stateDir: string,
  buildId: string,
  digest: string,
): EvidenceEnvelope<DeploymentAdmissionEvidence> | undefined {
  const isAdmission = (value: unknown): value is DeploymentAdmissionEvidence => {
    const v = value as Partial<DeploymentAdmissionEvidence> | undefined;
    return Boolean(v && typeof v.deploymentId === "string" && typeof v.admittedAt === "string"
      && v.rollbackCapsuleValidated === true);
  };
  return readSealed(
    stateDir,
    join(qualificationEvidenceDir(stateDir), `deployment-admission-${buildId}.json`),
    "deployment-admission",
    buildId,
    digest,
    isAdmission,
  );
}

export async function readReleaseEvidence(input: {
  artifactPath: string;
  stateDir: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ReleaseEvidence & { diagnostics: string[]; runtimePrerequisites?: { schemaContractOk?: boolean; runtimeConfigFingerprint?: string } }> {
  const { artifactPath, stateDir, env = process.env } = input;
  const meta = readBuildIdentity(join(artifactPath, "build-meta.json"));
  const buildId = meta.buildId ?? "unknown";
  const digest = meta.contentSha256 ?? "";
  const diagnostics: string[] = [];
  const evidence: ReleaseEvidence & { diagnostics: string[]; runtimePrerequisites?: { schemaContractOk?: boolean; runtimeConfigFingerprint?: string } } = { diagnostics };

  const testReport = readSealed(
    stateDir,
    candidateTestReportEvidencePath(stateDir, buildId),
    "test-manifest",
    buildId,
    digest,
    validateTestReport,
  );
  if (testReport) evidence.testReport = testReport;
  else diagnostics.push("no authentic candidate-bound passing test report");

  const inference = readSealed(
    stateDir,
    providerPreflightEvidencePath(stateDir, buildId),
    "hermes-provider-preflight",
    buildId,
    digest,
    validateInference,
  );
  if (inference) evidence.inference = inference;
  else diagnostics.push("no authentic candidate-bound Hermes inference preflight");

  evidence.productionAcceptance = readProductionAcceptanceEvidence(stateDir, buildId, digest);
  evidence.deploymentAdmission = readDeploymentAdmissionEvidence(stateDir, buildId, digest);

  const active = resolveActiveGeneration({ stateDir, env });
  if (!active || active.buildId !== buildId) {
    diagnostics.push("candidate is not the active generation; live qualification evidence is not applicable");
    return evidence;
  }

  try {
    const status = await runQualifyStatus([], env);
    if (status.assessmentMode !== "live_authenticated" || status.identitySource !== "authenticated_mcp") {
      diagnostics.push("live qualification status was not authenticated; refusing to use it as evidence");
      return evidence;
    }
    const executionId = `${status.buildId}:${status.toolSurfaceVersion}`;
    const live: LiveRuntimeEvidence = {
      candidateBuildId: buildId,
      contentSha256: digest,
      buildId: status.buildId,
      toolSurfaceVersion: status.toolSurfaceVersion,
      ready: status.serverReadiness === "READY",
      identitySource: "authenticated_mcp",
    };
    const operational: OperationalQualificationEvidence = {
      candidateBuildId: buildId,
      contentSha256: digest,
      qualified: status.qualified,
      statusSource: "authenticated_mcp",
      observedAt: new Date().toISOString(),
    };
    evidence.liveRuntime = seal(stateDir, "live-runtime", executionId, buildId, digest, live);
    evidence.operationalQualification = seal(stateDir, "live-qualification", executionId, buildId, digest, operational);
    if (status.schemaContractOk !== undefined || status.runtimeConfigFingerprint) {
      evidence.runtimePrerequisites = {
        ...(status.schemaContractOk !== undefined ? { schemaContractOk: status.schemaContractOk } : {}),
        ...(status.runtimeConfigFingerprint ? { runtimeConfigFingerprint: status.runtimeConfigFingerprint } : {}),
      };
    }
  } catch (error) {
    diagnostics.push(`live qualification identity unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  return evidence;
}
