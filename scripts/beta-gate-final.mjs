// Final stable-beta qualification gate.
//
// This is intentionally a small evidence joiner. The code gate, continuity
// workload, CI-observed deployment uptime, and fresh external host-catalog
// probe run independently; qualify only when all evidence describes the same
// candidate and the checkout is clean and unchanged at the final decision.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MINIMUM_DEPLOYMENT_UPTIME_MS,
  validateBetaDeploymentUptimeReceipt,
  validateBetaFaultMatrix,
  validateBetaSoakEvidence,
} from "./beta-soak-contract.mjs";
import { validateBetaExternalCatalogReceipt } from "./beta-external-catalog-contract.mjs";
import { validateOperationalReceiptReport } from "./lib/operational-receipt-contract.mjs";
import { RELEASE_RECEIPT_VERSION, validateCombinedQualificationReceipt } from "./lib/release-evidence-contract.mjs";
// The trusted, format-aware release verifier. Reused here rather than
// re-implemented: a combined qualification receipt must not carry its own
// integrity algorithm.
import { verifyReleaseArtifact } from "./lib/release-retention.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const codeReceiptPath = resolve(process.env.KONTROL_BETA_CODE_RECEIPT ?? join(root, "beta-code-qualification.json"));
const soakReportPath = resolve(process.env.KONTROL_BETA_SOAK_REPORT ?? join(root, "beta-soak.json"));
const deploymentUptimeReceiptPath = resolve(process.env.KONTROL_BETA_DEPLOYMENT_UPTIME_RECEIPT ?? join(root, "deployment-uptime-qualification.json"));
const externalCatalogReceiptPath = resolve(process.env.KONTROL_BETA_EXTERNAL_CATALOG_RECEIPT ?? join(root, "beta-external-catalog.json"));
const operationalReceiptPath = resolve(
  process.env.KONTROL_BETA_OPERATIONAL_RECEIPT
    ?? process.env.KONTROL_OPERATIONAL_RECEIPT_REPORT
    ?? join(root, "beta-operational-receipts.json"),
);
const receiptPath = resolve(process.env.KONTROL_BETA_RECEIPT ?? join(root, "beta-qualification.json"));
const MINIMUM_DEPLOYMENT_UPTIME_HOURS = MINIMUM_DEPLOYMENT_UPTIME_MS / 3_600_000;

function gitSha() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function gitStatus() {
  try {
    const output = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim();
    return output ? output.split("\n") : [];
  } catch (error) {
    return [`git status failed: ${error instanceof Error ? error.message : String(error)}`];
  }
}

function readJson(path) {
  try {
    return { value: JSON.parse(readFileSync(path, "utf8")) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function writeReceipt(receipt) {
  mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
  const temporary = `${receiptPath}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, receiptPath);
}

const codeResult = readJson(codeReceiptPath);
const soakResult = readJson(soakReportPath);
const deploymentUptimeResult = readJson(deploymentUptimeReceiptPath);
const externalCatalogResult = readJson(externalCatalogReceiptPath);
const operationalResult = readJson(operationalReceiptPath);
const code = codeResult.value;
const soak = soakResult.value;
const deploymentUptime = deploymentUptimeResult.value;
const externalCatalog = externalCatalogResult.value;
const operationalReport = operationalResult.value;
const finalGitSha = gitSha();
const finalDirtyPaths = gitStatus();
const candidate = code?.candidate;
const candidateMetadata = candidate?.metadata;
const candidateBuildId = candidate?.buildId;
const codeStart = code?.source?.started;
const codeFinish = code?.source?.finished;
const soakStart = soak?.snapshots?.started;
const soakFinish = soak?.snapshots?.finished;
const soakAssertions = soak?.assertions;
const soakEvidenceCheck = validateBetaSoakEvidence(soak, {
  candidateBuildId,
  sourceSha: codeStart?.gitSha,
});
const faultMatrixCheck = validateBetaFaultMatrix(code?.faultMatrix, { candidateBuildId });
const soakWindowValid = soakEvidenceCheck.timestampsValid && soakEvidenceCheck.durationValid;
const uptimeChecks = deploymentUptime?.checks;
// K-REV-030 / K-REV-043: the gate enforces that the uptime receipt describes
// the SAME declared deployment subject (service + state directory) and the
// SAME runtime generation/instance that endured the continuity workload — not
// merely the same build ID. requireSubjectBinding fails closed if any expected
// subject/generation/instance identity is missing.
const deploymentUptimeCheck = validateBetaDeploymentUptimeReceipt(deploymentUptime, {
  candidateBuildId,
  sourceSha: codeStart?.gitSha,
  contentSha256: candidateMetadata?.contentSha256,
  minimumCheckedAt: soak?.finishedAt,
  requireSubjectBinding: true,
  expectedServiceName: soak?.deploymentSubject?.serviceName ?? "__undeclared__",
  expectedStateDirectory: soak?.deploymentSubject?.stateDirectory ?? "__undeclared__",
  expectedGenerationId: soakFinish?.generationId,
  expectedInstanceId: soakFinish?.instanceId,
});
const deploymentUptimeQualified = deploymentUptimeCheck.valid;

const sourceUnchanged = Boolean(
  code?.codeQualified === true
  && codeStart?.gitSha
  && codeStart.gitSha === codeFinish?.gitSha
  && codeStart.gitSha === finalGitSha
  && Array.isArray(codeStart.dirtyPaths)
  && Array.isArray(codeFinish?.dirtyPaths)
  && codeStart.dirtyPaths.length === 0
  && codeFinish.dirtyPaths.length === 0
  && finalDirtyPaths.length === 0,
);
const candidateIdentity = Boolean(
  candidateBuildId
  && candidateMetadata?.buildId === candidateBuildId
  && candidateMetadata.gitSha === codeStart?.gitSha
  && Number(candidateMetadata.gitDirty) === 0,
);
// Independent candidate-byte verification, computed BEFORE the combined
// predicate. A receipt must never read "qualified" on metadata alone: the
// exact candidate bytes are re-hashed with the trusted format-aware verifier
// and must agree with the candidate build identity.
let artifactContentVerified = false;
let artifactHashError;
if (candidate?.artifactPath) {
  const verification = verifyReleaseArtifact(resolve(root, candidate.artifactPath));
  artifactContentVerified = verification.ok
    && verification.buildId === candidateBuildId
    && verification.contentSha256 === candidateMetadata?.contentSha256;
  if (!verification.ok) artifactHashError = verification.reason;
  else if (verification.buildId !== candidateBuildId) {
    artifactHashError = `verified build ${verification.buildId} does not match candidate ${String(candidateBuildId)}`;
  } else if (verification.contentSha256 !== candidateMetadata?.contentSha256) {
    artifactHashError = "verified content hash does not match the candidate metadata";
  }
} else {
  artifactHashError = "candidate receipt names no artifact path";
}
const soakIdentity = Boolean(
  soakEvidenceCheck.valid
  && soakStart?.generationAuthority?.activeBuildId === candidateBuildId
  && soakFinish?.generationAuthority?.activeBuildId === candidateBuildId
  && (soakStart?.generationAuthority?.generationRecordSameTrack !== true
    || soakStart?.generationAuthority?.generationRecordActiveBuildId === candidateBuildId)
  && (soakFinish?.generationAuthority?.generationRecordSameTrack !== true
    || soakFinish?.generationAuthority?.generationRecordActiveBuildId === candidateBuildId),
);
const soakAssertionsPass = Boolean(
  soakEvidenceCheck.assertionsValid
  && soakEvidenceCheck.generationConsistent
  && soakEvidenceCheck.supervisorCountersValid
  && soakEvidenceCheck.durationValid,
);
const expectedMcpVersion = typeof candidateMetadata?.version === "string"
  && typeof candidateMetadata?.contentSha256 === "string"
  ? `${candidateMetadata.version}+${candidateMetadata.contentSha256}`
  : undefined;
const externalCatalogCheck = validateBetaExternalCatalogReceipt(externalCatalog, {
  candidateBuildId,
  expectedMcpVersion,
  soak,
});
const externalCatalogFresh = externalCatalogCheck.valid;

// K-REV-038: operational receipts are mandatory in the split final gate just
// as in the combined beta gate, validated through the shared authority.
const expectedSubjectFingerprints = {};
for (const [key, value] of Object.entries(process.env)) {
  if (key.startsWith("KONTROL_EXPECTED_SUBJECT_") && value) {
    expectedSubjectFingerprints[key.slice("KONTROL_EXPECTED_SUBJECT_".length).toLowerCase()] = value;
  }
}
const operationalCheck = validateOperationalReceiptReport(operationalReport, {
  candidateBuildId,
  expectedToolSurfaceVersion: candidateMetadata?.toolSurfaceVersion
    || process.env.KONTROL_EXPECTED_TOOL_SURFACE_VERSION
    || undefined,
  expectedWorkspaceAppBuildId: candidateMetadata?.workspaceAppBuildId || undefined,
  expectedDeploymentProfile: process.env.KONTROL_DEPLOYMENT_PROFILE || undefined,
  expectedRequiredCapabilities: process.env.KONTROL_REQUIRED_CAPABILITIES
    ? process.env.KONTROL_REQUIRED_CAPABILITIES.split(",").map((k) => k.trim()).filter(Boolean)
    : undefined,
  requireAgentMessageReceipt: process.env.KONTROL_REQUIRE_AGENT_MESSAGE_RECEIPT === "1",
  expectedSubjectFingerprints,
});
const operationalReceiptsQualified = operationalCheck.valid;

const receipt = {
  kind: "kontrol-beta-qualification",
  receiptVersion: RELEASE_RECEIPT_VERSION,
  stage: "combined",
  status: "failed",
  qualified: false,
  codeQualified: false,
  deploymentQualified: false,
  releaseQualified: false,
  promotionEligible: false,
  createdAt: new Date().toISOString(),
  policy: {
    cleanCheckoutRequired: true,
    matchingCodeReceiptRequired: true,
    matchingDeploymentUptimeReceiptRequired: true,
    operationalReceiptsRequired: true,
    minimumDeploymentUptimeHours: MINIMUM_DEPLOYMENT_UPTIME_HOURS,
    soakContinuityWorkloadRequired: true,
    diagnosticsRequired: true,
    tunnelMonitoringRequired: true,
  },
  inputs: {
    codeReceiptPath,
    soakReportPath,
    deploymentUptimeReceiptPath,
    externalCatalogReceiptPath,
    operationalReceiptPath,
  },
  candidate: candidate ? {
    buildId: candidateBuildId,
    sourceGitSha: codeStart?.gitSha ?? candidateMetadata?.gitSha,
    contentSha256: candidateMetadata?.contentSha256,
    artifactPath: candidate.artifactPath,
    metadata: candidateMetadata,
  } : undefined,
  source: {
    codeStarted: codeStart,
    codeFinished: codeFinish,
    final: { gitSha: finalGitSha, dirtyPaths: finalDirtyPaths },
    unchanged: sourceUnchanged,
  },
  soak: soak ? {
    status: soak.status,
    verdict: soakEvidenceCheck.verdict,
    expectedBuildId: soak.expectedBuildId,
    transport: soak.transport,
    sseProbeRuns: soak.sseProbeRuns,
    sseProbeFailures: soak.sseProbeFailures,
    sseLastEvidence: soak.sseLastEvidence,
    started: soakStart,
    finished: soakFinish,
    assertions: soakAssertions,
    missingAssertions: soakEvidenceCheck.missingAssertions,
    invalidAssertions: soakEvidenceCheck.invalidAssertions,
    reasons: soakEvidenceCheck.reasons,
    windowValid: soakWindowValid,
    identity: soakIdentity,
    assertionsPass: soakAssertionsPass,
  } : { error: soakResult.error, verdict: "failed", identity: false, assertionsPass: false },
  deploymentUptime: deploymentUptime ? {
    status: deploymentUptime.status,
    qualified: deploymentUptime.qualified === true,
    path: deploymentUptimeReceiptPath,
    startedAt: deploymentUptime.startedAt,
    checkedAt: deploymentUptime.checkedAt,
    uptimeMs: deploymentUptime.uptimeMs,
    subject: deploymentUptime.subject,
    deployment: deploymentUptime.deployment,
    checks: uptimeChecks,
    invalidReasons: deploymentUptimeCheck.reasons,
    valid: deploymentUptimeQualified,
  } : { path: deploymentUptimeReceiptPath, error: deploymentUptimeResult.error, valid: false },
  externalCatalog: externalCatalog ? {
    status: externalCatalog.status,
    path: externalCatalogReceiptPath,
    expectedBuildId: externalCatalog.expectedBuildId,
    expectedMcpVersion: externalCatalog.expectedMcpVersion,
    serverInfoVersion: externalCatalog.serverInfoVersion,
    hostCatalogVersion: externalCatalog.hostCatalogVersion,
    hostCatalogCapturedAt: externalCatalog.hostCatalogCapturedAt,
    startedAt: externalCatalog.startedAt,
    finishedAt: externalCatalog.finishedAt,
    url: externalCatalog.url,
    transport: externalCatalog.transport,
    externalHostStreaming: externalCatalog.externalHostStreaming,
    hostFacingTransportObservation: externalCatalog.hostFacingTransportObservation,
    evidence: {
      serverToolDescriptors: externalCatalog.serverToolDescriptors,
      hostToolDescriptors: externalCatalog.hostToolDescriptors,
      serverCatalogEvidence: externalCatalog.serverCatalogEvidence,
      externalHostObservation: externalCatalog.externalHostObservation,
      externalCatalogObservationRecord: externalCatalog.externalCatalogObservationRecord,
      hostCatalogHandshake: externalCatalog.hostCatalogHandshake,
      qualificationEvidenceAssociation: externalCatalog.qualificationEvidenceAssociation,
      externalTransport: externalCatalog.externalTransport,
      probeClientAcknowledgements: externalCatalog.probeClientAcknowledgements,
    },
    catalogParity: externalCatalog.catalogParity === true,
    freshHostExchange: externalCatalog.freshHostExchange === true,
    ...externalCatalogCheck,
    freshForDeployedCandidate: externalCatalogFresh,
  } : { path: externalCatalogReceiptPath, error: externalCatalogResult.error, freshForDeployedCandidate: false },
  operationalReceipts: operationalReport ? {
    path: operationalReceiptPath,
    kind: operationalReport.kind,
    schemaVersion: operationalReport.schemaVersion,
    createdAt: operationalReport.createdAt,
    expiresAt: operationalReport.expiresAt,
    buildId: operationalReport.buildId,
    workspaceAppBuildId: operationalReport.workspaceAppBuildId,
    toolSurfaceVersion: operationalReport.toolSurfaceVersion,
    deploymentProfile: operationalReport.deploymentProfile,
    requiredCapabilities: operationalReport.requiredCapabilities,
    requiredKinds: operationalCheck.requiredKinds,
    missingKinds: operationalCheck.missingKinds,
    failedKinds: operationalCheck.failedKinds,
    contentSha256: operationalCheck.contentSha256,
    qualified: operationalReport.qualified === true,
    valid: operationalReceiptsQualified,
    reasons: operationalCheck.reasons,
    results: operationalReport.results,
  } : { path: operationalReceiptPath, error: operationalResult.error, valid: false, qualified: false, reasons: operationalCheck.reasons },
  checks: {
    codeReceiptPresent: Boolean(code),
    codeQualified: code?.codeQualified === true,
    faultMatrixQualified: faultMatrixCheck.valid,
    supervisedMissionLoopQualified: faultMatrixCheck.valid,
    candidateIdentity,
    artifactBytesVerified: artifactContentVerified,
    sourceUnchanged,
    soakWindowValid,
    soakIdentity,
    soakAssertionsPass,
    deploymentUptimeQualified,
    externalCatalogFresh,
    operationalReceiptsQualified,
  },
};
const allChecksPassed = Object.values(receipt.checks).every(Boolean);
const codeTierQualified = Boolean(code?.codeQualified === true && candidateIdentity && sourceUnchanged);
const artifactTierQualified = Boolean(codeTierQualified && artifactContentVerified);
const deploymentTierQualified = Boolean(
  artifactTierQualified
  && soakIdentity && soakAssertionsPass && deploymentUptimeQualified
  && operationalReceiptsQualified
  && (externalCatalogCheck.externalTransportVerified === true || externalCatalogCheck.serverCorrelatedSecureTunnel === true || externalCatalogCheck.transportQualified === true),
);
receipt.codeQualified = codeTierQualified;
receipt.deploymentQualified = deploymentTierQualified;
receipt.releaseQualified = allChecksPassed;
receipt.promotionEligible = allChecksPassed;
receipt.qualified = allChecksPassed;
receipt.status = allChecksPassed ? "qualified" : "failed";

// K-REV-039: self-verify the produced combined receipt through the shared
// release evidence contract before writing it as qualified.
if (receipt.qualified) {
  const contractCheck = validateCombinedQualificationReceipt(receipt, {
    expectedBuildId: candidateBuildId,
    expectedSourceSha: codeStart?.gitSha,
    expectedContentSha256: candidateMetadata?.contentSha256,
  });
  if (!contractCheck.valid) {
    receipt.qualified = false;
    receipt.releaseQualified = false;
    receipt.promotionEligible = false;
    receipt.status = "failed";
    receipt.contractValidationReasons = contractCheck.reasons;
  }
}

// Diagnostic qualification tiers: a view over the evidence above, never a
// qualification authority. Code-qualified means the committed tree builds
// and tests; artifact-qualified additionally re-hashes the candidate bytes
// against its metadata; deployment-qualified additionally requires observed
// soak, real deployment uptime, operational receipts, and a verified external
// transport. A passing test suite is never presented as an operationally
// qualified deployment.
receipt.qualificationTiers = {
  codeQualified: {
    status: codeTierQualified ? "qualified" : "blocked",
    evidence: { codeQualified: code?.codeQualified === true, candidateIdentity, sourceUnchanged },
  },
  artifactQualified: {
    status: artifactTierQualified ? "qualified" : codeTierQualified ? "degraded" : "blocked",
    evidence: { artifactContentVerified, ...(artifactHashError ? { artifactHashError } : {}) },
  },
  deploymentQualified: {
    status: deploymentTierQualified ? "qualified" : artifactTierQualified ? "degraded" : "blocked",
    evidence: {
      soakIdentity,
      soakAssertionsPass,
      deploymentUptimeQualified,
      operationalReceiptsQualified,
      externalTransportVerified: Boolean(externalCatalogCheck.externalTransportVerified || externalCatalogCheck.serverCorrelatedSecureTunnel),
      transportQualification: externalCatalogCheck.transportQualification,
      hostQualification: externalCatalogCheck.hostQualification,
    },
  },
};
receipt.highestQualificationTier = receipt.qualificationTiers.deploymentQualified.status === "qualified"
  ? "deployment-qualified"
  : receipt.qualificationTiers.artifactQualified.status === "qualified"
    ? "artifact-qualified"
    : receipt.qualificationTiers.codeQualified.status === "qualified"
      ? "code-qualified"
      : "blocked";
receipt.finishedAt = new Date().toISOString();
writeReceipt(receipt);

console.log(`[beta-gate-final] ${receipt.qualified ? "QUALIFIED" : "NOT QUALIFIED"}`);
console.log(`[beta-gate-final] receipt=${receiptPath}`);
if (!receipt.qualified) process.exitCode = 1;
