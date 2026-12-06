#!/usr/bin/env node
// P1-E: qualification evaluation authority.
//
// This module applies release policy to exact candidate-bound evidence. It is
// deliberately side-effect-free: it launches no processes, performs no I/O,
// and owns no run identity. The qualification CONTROLLER (beta-gate.mjs) owns
// orchestration and the durable receipt; the PROCESS EXECUTOR
// (qualification-process.mjs) owns child lifecycle; this EVALUATOR owns only
// the verdict. The reviewer/operator approves promotion but cannot forge test
// results or bypass required evidence: a non-passing verdict is the only
// output this module can produce for failing evidence.
import { validateBetaSoakEvidence } from "../beta-soak-contract.mjs";

// Evidence classes that belong to deployment/continuity/operational
// qualification, not to code qualification. A code-phase failure and a
// deployment-phase failure are different verdicts; diagnostic continuation
// runs both, the verdict keeps them distinct.
export const NON_CODE_EVIDENCE_PHASES = [
  "continuity-soak-evidence",
  "deployment-uptime-evidence",
  "external-host-catalog-evidence",
  "operational-receipts",
  "operational-receipts-evidence",
];

// Every executor outcome other than an explicit pass blocks qualification.
// "warning" is the single tolerated non-pass: a dirty checkout observed under
// an explicit --allow-dirty engineering-feedback run (which can still never
// produce a qualified stable-beta receipt via cleanAtEnd).
export function isHardFailure(phase) {
  return phase?.status !== "passed" && phase?.status !== "warning";
}

export function evaluateCandidateIdentity({ candidate, sourceStarted, endingGitSha, endingDirtyPaths }) {
  const metadata = candidate?.metadata;
  const pass = Boolean(
    candidate?.buildId
    && metadata?.buildId === candidate.buildId
    && metadata?.gitSha === sourceStarted?.gitSha
    && Number(metadata?.gitDirty) === (sourceStarted?.dirtyPaths ?? []).length
    && endingGitSha === sourceStarted?.gitSha
    && JSON.stringify(sourceStarted?.dirtyPaths ?? []) === JSON.stringify(endingDirtyPaths ?? []),
  );
  return {
    id: "candidate-source-identity",
    command: "build-meta.json + git status --porcelain + git rev-parse HEAD",
    status: pass ? "passed" : "failed",
    candidateBuildId: candidate?.buildId,
    candidateGitSha: metadata?.gitSha,
    candidateGitDirty: metadata?.gitDirty,
    sourceStartedGitSha: sourceStarted?.gitSha,
    sourceFinishedGitSha: endingGitSha,
    sourceStartedDirtyPaths: sourceStarted?.dirtyPaths,
    sourceFinishedDirtyPaths: endingDirtyPaths,
    finishedAt: new Date().toISOString(),
    pass,
  };
}

export function evaluateSoakEvidence(soak, { candidateBuildId, sourceStartedGitSha }) {
  const check = validateBetaSoakEvidence(soak, {
    candidateBuildId,
    sourceSha: sourceStartedGitSha,
  });
  return {
    passed: check.valid,
    verdict: check.verdict,
    timestampsValid: check.timestampsValid,
    buildMatches: check.buildMatches,
    sourceMatches: check.sourceMatches,
    generationConsistent: check.generationConsistent,
    supervisorCountersValid: check.supervisorCountersValid,
    durationValid: check.durationValid,
    assertions: check.assertionsValid,
    missingAssertions: check.missingAssertions,
    invalidAssertions: check.invalidAssertions,
    reasons: check.reasons,
    reason: check.valid ? undefined : check.reasons.join("; "),
  };
}

// Pure verdict over assembled evidence. `phases` are the controller's
// recorded executor outcomes; this function never re-runs them.
//
// K-REV-042: code-only success produces `status: "code_qualified"`,
// `codeQualified: true`, `releaseQualified: false`, `deploymentQualified: false`,
// `promotionEligible: false`, and `qualified: false` so downstream consumers
// can never confuse code qualification with overall release qualification.
export function evaluateGateVerdict({
  phases = [],
  codeOnly = false,
  cleanPass = false,
  candidateIdentityPass = false,
  identityStable = false,
  dirtySetStable = false,
  cleanAtEnd = false,
}) {
  const hardFailures = phases.filter(isHardFailure);
  const codeFailures = hardFailures.filter((phase) => !NON_CODE_EVIDENCE_PHASES.includes(phase.id));
  const codeQualified = cleanPass
    && codeFailures.length === 0
    && candidateIdentityPass
    && identityStable
    && dirtySetStable
    && cleanAtEnd;

  if (codeOnly) {
    return {
      stage: "code",
      codeQualified,
      soakQualified: false,
      operationalQualified: false,
      deploymentQualified: false,
      releaseQualified: false,
      promotionEligible: false,
      qualified: false,
      status: codeQualified ? "code_qualified" : "code_failed",
      resultLabel: codeQualified ? "CODE QUALIFIED; DEPLOYMENT EVIDENCE REQUIRED" : "NOT QUALIFIED",
    };
  }

  const soakPassed = phases.find((phase) => phase.id === "continuity-soak-evidence")?.status === "passed";
  const uptimePassed = phases.find((phase) => phase.id === "deployment-uptime-evidence")?.status === "passed";
  const externalCatalogPassed = phases.find((phase) => phase.id === "external-host-catalog-evidence")?.status === "passed";
  const operationalPassed = phases.find((phase) => phase.id === "operational-receipts-evidence")?.status === "passed";

  const soakQualified = soakPassed && uptimePassed && externalCatalogPassed;
  const deploymentQualified = codeQualified && soakPassed && uptimePassed && operationalPassed;
  const releaseQualified = codeQualified && soakPassed && uptimePassed && externalCatalogPassed && operationalPassed;
  return {
    stage: "combined",
    codeQualified,
    soakQualified,
    operationalQualified: operationalPassed,
    deploymentQualified,
    releaseQualified,
    promotionEligible: releaseQualified,
    qualified: releaseQualified,
    status: releaseQualified ? "qualified" : "failed",
    resultLabel: releaseQualified
      ? "QUALIFIED"
      : codeQualified
        ? "CODE QUALIFIED; UPTIME, CONTINUITY, OPERATIONAL RECEIPTS, OR EXTERNAL CATALOG EVIDENCE REQUIRED"
        : "NOT QUALIFIED",
  };
}
