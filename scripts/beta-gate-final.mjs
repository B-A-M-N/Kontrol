// Final stable-beta qualification gate.
//
// This is intentionally a small evidence joiner. The code gate, continuity
// workload, CI-observed deployment uptime, operational receipts, and fresh
// external host-catalog probe run independently; qualify only when all
// underlying evidence validates for the same candidate and the checkout is
// clean and unchanged at the final decision.
//
// K-REV-050: shares `assembleCombinedQualificationReceipt` with
// `scripts/beta-gate.mjs` so combined and split gates emit identical v3
// receipts.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  RELEASE_POLICY_TRACKS,
  assembleCombinedQualificationReceipt,
  validateQualificationForTrack,
} from "./lib/release-evidence-contract.mjs";
import { verifyReleaseArtifact } from "./lib/release-retention.mjs";

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const selectedTrack = option("--track")
  ?? process.env.KONTROL_RELEASE_TRACK
  ?? RELEASE_POLICY_TRACKS.PUBLIC_CHATGPT_QUALIFIED;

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
const candidate = code?.candidate;
const candidateMetadata = candidate?.metadata;
const candidateBuildId = candidate?.buildId;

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

const expectedSubjectFingerprints = {};
for (const [key, value] of Object.entries(process.env)) {
  if (key.startsWith("KONTROL_EXPECTED_SUBJECT_") && value) {
    expectedSubjectFingerprints[key.slice("KONTROL_EXPECTED_SUBJECT_".length).toLowerCase()] = value;
  }
}

const receipt = assembleCombinedQualificationReceipt({
  inputs: {
    codeReceiptPath,
    soakReportPath,
    deploymentUptimeReceiptPath,
    externalCatalogReceiptPath,
    operationalReceiptPath,
  },
  codeReceiptPresent: Boolean(code),
  codeQualified: code?.codeQualified === true,
  candidate,
  source: {
    codeStarted: code?.source?.started,
    codeFinished: code?.source?.finished,
    final: { gitSha: gitSha(), dirtyPaths: gitStatus() },
  },
  faultMatrix: code?.faultMatrix,
  soak: soakResult.value,
  soakError: soakResult.error,
  deploymentUptime: deploymentUptimeResult.value,
  deploymentUptimeError: deploymentUptimeResult.error,
  externalCatalog: externalCatalogResult.value,
  externalCatalogError: externalCatalogResult.error,
  operationalReport: operationalResult.value,
  operationalError: operationalResult.error,
  artifactContentVerified,
  artifactHashError,
  expectedToolSurfaceVersion: candidateMetadata?.toolSurfaceVersion
    || process.env.KONTROL_EXPECTED_TOOL_SURFACE_VERSION
    || undefined,
  expectedDeploymentProfile: process.env.KONTROL_DEPLOYMENT_PROFILE || undefined,
  expectedRequiredCapabilities: process.env.KONTROL_REQUIRED_CAPABILITIES
    ? process.env.KONTROL_REQUIRED_CAPABILITIES.split(",").map((k) => k.trim()).filter(Boolean)
    : undefined,
  requireAgentMessageReceipt: process.env.KONTROL_REQUIRE_AGENT_MESSAGE_RECEIPT === "1",
  expectedSubjectFingerprints,
});

const trackQualification = validateQualificationForTrack(receipt, selectedTrack, {
  expectedBuildId: candidateBuildId,
  expectedSourceSha: code?.source?.started?.gitSha,
  expectedContentSha256: candidateMetadata?.contentSha256,
  expectedSubjectFingerprints,
});
receipt.selectedTrack = selectedTrack;
receipt.trackQualification = {
  track: selectedTrack,
  valid: trackQualification.valid,
  publicReleaseEligible: trackQualification.publicReleaseEligible,
  unsupportedClaims: trackQualification.unsupportedClaims ?? [],
  reasons: trackQualification.reasons,
};

writeReceipt(receipt);
console.log(`[beta-gate-final] track=${selectedTrack} ${trackQualification.valid ? "QUALIFIED" : "NOT QUALIFIED"} (universal_combined=${receipt.qualified})`);
console.log(`[beta-gate-final] receipt=${receiptPath}`);
if (!trackQualification.valid) process.exitCode = 1;
