// K-REV-039 / K-REV-049 / K-REV-050: shared, strict, versioned release
// evidence authority and unified combined-receipt assembler.
//
// Used by beta-gate.mjs (combined mode), beta-gate-final.mjs (split mode),
// release-verify.mjs, release-bundle.mjs, and package-stage.mjs.
//
// K-REV-049: Publication NEVER trusts projected summary booleans alone.
// Every v3 combined qualification receipt carries its digest-bound
// `underlyingEvidence` payloads (faultMatrix, soak, deploymentUptime,
// externalCatalog, operationalReceipts), and `validateCombinedQualificationReceipt`
// independently re-runs every underlying validator over those raw payloads.
//
// K-REV-050: Both `beta-gate.mjs` (combined) and `beta-gate-final.mjs` (split)
// assemble their final receipt through `assembleCombinedQualificationReceipt()`,
// guaranteeing identical schema, provenance, and validation semantics.
import { createHash } from "node:crypto";
import {
  MINIMUM_DEPLOYMENT_UPTIME_MS,
  validateBetaDeploymentUptimeReceipt,
  validateBetaFaultMatrix,
  validateBetaSoakEvidence,
} from "../beta-soak-contract.mjs";
import { validateBetaExternalCatalogReceipt } from "../beta-external-catalog-contract.mjs";
import { validateOperationalReceiptReport } from "./operational-receipt-contract.mjs";

export const RELEASE_RECEIPT_KIND = "kontrol-beta-qualification";
export const RELEASE_RECEIPT_VERSION = 3;

export const REQUIRED_COMBINED_CHECKS = Object.freeze([
  "codeReceiptPresent",
  "codeQualified",
  "faultMatrixQualified",
  "supervisedMissionLoopQualified",
  "candidateIdentity",
  "artifactBytesVerified",
  "sourceUnchanged",
  "soakWindowValid",
  "soakIdentity",
  "soakAssertionsPass",
  "deploymentUptimeQualified",
  "externalCatalogFresh",
  "operationalReceiptsQualified",
]);

export const REQUIRED_UNDERLYING_EVIDENCE_KEYS = Object.freeze([
  "faultMatrix",
  "soak",
  "deploymentUptime",
  "externalCatalog",
  "operationalReceipts",
]);

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isHexSha(value, minLength = 16) {
  return typeof value === "string" && /^[a-f0-9]+$/i.test(value) && value.length >= minLength;
}

function isGitSha(value) {
  return typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function computeEvidenceDigest(value) {
  if (value === undefined || value === null) return "";
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/**
 * K-REV-050: Canonical combined-qualification receipt assembler shared by both
 * `scripts/beta-gate.mjs` (combined mode) and `scripts/beta-gate-final.mjs`
 * (split mode). Produces identical v3 receipts with digest-bound underlying
 * evidence and self-verifies through `validateCombinedQualificationReceipt`.
 */
export function assembleCombinedQualificationReceipt({
  inputs = {},
  codeReceiptPresent = true,
  codeQualified = false,
  candidate,
  source = {},
  faultMatrix,
  soak,
  soakError,
  deploymentUptime,
  deploymentUptimeError,
  externalCatalog,
  externalCatalogError,
  operationalReport,
  operationalError,
  artifactContentVerified = false,
  artifactHashError,
  expectedToolSurfaceVersion,
  expectedDeploymentProfile,
  expectedRequiredCapabilities,
  requireAgentMessageReceipt = false,
  expectedSubjectFingerprints = {},
  nowMs,
  extraFields = {},
} = {}) {
  const candidateMetadata = candidate?.metadata;
  const candidateBuildId = candidate?.buildId;
  const codeStart = source.codeStarted;
  const codeFinish = source.codeFinished;
  const finalSource = source.final ?? { gitSha: codeFinish?.gitSha, dirtyPaths: codeFinish?.dirtyPaths ?? [] };
  const sourceUnchanged = Boolean(
    codeQualified === true
    && codeStart?.gitSha
    && codeStart.gitSha === codeFinish?.gitSha
    && codeStart.gitSha === finalSource?.gitSha
    && Array.isArray(codeStart.dirtyPaths)
    && Array.isArray(codeFinish?.dirtyPaths)
    && Array.isArray(finalSource?.dirtyPaths)
    && codeStart.dirtyPaths.length === 0
    && codeFinish.dirtyPaths.length === 0
    && finalSource.dirtyPaths.length === 0,
  );
  const candidateIdentity = Boolean(
    candidateBuildId
    && candidateMetadata?.buildId === candidateBuildId
    && candidateMetadata.gitSha === codeStart?.gitSha
    && Number(candidateMetadata.gitDirty) === 0,
  );

  const soakStart = soak?.snapshots?.started;
  const soakFinish = soak?.snapshots?.finished;
  const faultMatrixCheck = validateBetaFaultMatrix(faultMatrix, { candidateBuildId });
  const soakEvidenceCheck = validateBetaSoakEvidence(soak, {
    candidateBuildId,
    sourceSha: codeStart?.gitSha,
  });
  const soakWindowValid = soakEvidenceCheck.timestampsValid && soakEvidenceCheck.durationValid;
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
    && soakEvidenceCheck.continuityPolicyValid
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

  const operationalCheck = validateOperationalReceiptReport(operationalReport, {
    candidateBuildId,
    expectedToolSurfaceVersion: expectedToolSurfaceVersion ?? candidateMetadata?.toolSurfaceVersion,
    expectedWorkspaceAppBuildId: candidateMetadata?.workspaceAppBuildId || undefined,
    expectedDeploymentProfile,
    expectedRequiredCapabilities,
    requireAgentMessageReceipt,
    expectedSubjectFingerprints,
    nowMs,
  });
  const operationalReceiptsQualified = operationalCheck.valid;

  const underlyingEvidence = {
    faultMatrix: faultMatrix ?? null,
    soak: soak ?? null,
    deploymentUptime: deploymentUptime ?? null,
    externalCatalog: externalCatalog ?? null,
    operationalReceipts: operationalReport ?? null,
  };
  const evidenceDigests = {
    faultMatrix: faultMatrix ? computeEvidenceDigest(faultMatrix) : null,
    soak: soak ? computeEvidenceDigest(soak) : null,
    deploymentUptime: deploymentUptime ? computeEvidenceDigest(deploymentUptime) : null,
    externalCatalog: externalCatalog ? computeEvidenceDigest(externalCatalog) : null,
    operationalReceipts: operationalReport ? computeEvidenceDigest(operationalReport) : null,
  };

  const receipt = {
    ...extraFields,
    kind: RELEASE_RECEIPT_KIND,
    receiptVersion: RELEASE_RECEIPT_VERSION,
    stage: "combined",
    status: "failed",
    qualified: false,
    codeQualified: false,
    deploymentQualified: false,
    releaseQualified: false,
    promotionEligible: false,
    createdAt: extraFields.createdAt ?? new Date().toISOString(),
    policy: {
      cleanCheckoutRequired: true,
      matchingCodeReceiptRequired: true,
      matchingDeploymentUptimeReceiptRequired: true,
      operationalReceiptsRequired: true,
      minimumDeploymentUptimeHours: MINIMUM_DEPLOYMENT_UPTIME_MS / 3_600_000,
      soakContinuityWorkloadRequired: true,
      diagnosticsRequired: true,
      tunnelMonitoringRequired: true,
      ...(extraFields.policy ?? {}),
    },
    inputs,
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
      final: finalSource,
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
      assertions: soak.assertions,
      missingAssertions: soakEvidenceCheck.missingAssertions,
      invalidAssertions: soakEvidenceCheck.invalidAssertions,
      reasons: soakEvidenceCheck.reasons,
      windowValid: soakWindowValid,
      identity: soakIdentity,
      assertionsPass: soakAssertionsPass,
    } : { error: soakError, verdict: "failed", identity: false, assertionsPass: false },
    deploymentUptime: deploymentUptime ? {
      status: deploymentUptime.status,
      qualified: deploymentUptime.qualified === true,
      path: inputs.deploymentUptimeReceiptPath,
      startedAt: deploymentUptime.startedAt,
      checkedAt: deploymentUptime.checkedAt,
      uptimeMs: deploymentUptime.uptimeMs,
      subject: deploymentUptime.subject,
      deployment: deploymentUptime.deployment,
      checks: deploymentUptime.checks,
      invalidReasons: deploymentUptimeCheck.reasons,
      valid: deploymentUptimeQualified,
    } : { path: inputs.deploymentUptimeReceiptPath, error: deploymentUptimeError, valid: false },
    externalCatalog: externalCatalog ? {
      status: externalCatalog.status,
      path: inputs.externalCatalogReceiptPath,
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
    } : { path: inputs.externalCatalogReceiptPath, error: externalCatalogError, freshForDeployedCandidate: false },
    operationalReceipts: operationalReport ? {
      path: inputs.operationalReceiptPath,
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
    } : { path: inputs.operationalReceiptPath, error: operationalError, valid: false, qualified: false, reasons: operationalCheck.reasons },
    underlyingEvidence,
    evidenceDigests,
    checks: {
      codeReceiptPresent: Boolean(codeReceiptPresent),
      codeQualified: codeQualified === true,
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
  const codeTierQualified = Boolean(codeQualified === true && candidateIdentity && sourceUnchanged);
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

  // K-REV-039 / K-REV-049: self-verify through the underlying-evidence validator.
  if (receipt.qualified) {
    const contractCheck = validateCombinedQualificationReceipt(receipt, {
      expectedBuildId: candidateBuildId,
      expectedSourceSha: codeStart?.gitSha,
      expectedContentSha256: candidateMetadata?.contentSha256,
      nowMs,
    });
    if (!contractCheck.valid) {
      receipt.qualified = false;
      receipt.releaseQualified = false;
      receipt.promotionEligible = false;
      receipt.status = "failed";
      receipt.contractValidationReasons = contractCheck.reasons;
    }
  }

  receipt.qualificationTiers = {
    codeQualified: {
      status: codeTierQualified ? "qualified" : "blocked",
      evidence: { codeQualified: codeQualified === true, candidateIdentity, sourceUnchanged },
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
  return receipt;
}

/**
 * Validate a combined qualification receipt against the strict v3 release
 * evidence contract. Independently re-validates all underlying evidence
 * payloads (faultMatrix, soak, deploymentUptime, externalCatalog,
 * operationalReceipts) rather than trusting projected summary booleans.
 */
export function validateCombinedQualificationReceipt(receipt, options = {}) {
  const reasons = [];

  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    return { valid: false, reasons: ["qualification receipt is missing or not an object"] };
  }

  if (receipt.kind !== RELEASE_RECEIPT_KIND) {
    reasons.push(`wrong receipt kind: ${String(receipt.kind ?? "missing")}`);
  }
  if (receipt.receiptVersion !== RELEASE_RECEIPT_VERSION) {
    reasons.push(
      `unsupported receiptVersion: ${String(receipt.receiptVersion ?? "missing")} (expected ${RELEASE_RECEIPT_VERSION})`,
    );
  }
  if (receipt.stage !== "combined") {
    reasons.push(`receipt stage is ${String(receipt.stage ?? "missing")}, expected "combined"`);
  }
  if (receipt.status !== "qualified") {
    reasons.push(`receipt status is ${String(receipt.status ?? "missing")}, expected "qualified"`);
  }
  if (receipt.qualified !== true) {
    reasons.push("receipt qualified flag is not true");
  }
  if (receipt.releaseQualified !== true) {
    reasons.push("receipt releaseQualified flag is not true");
  }
  if (receipt.deploymentQualified !== true) {
    reasons.push("receipt deploymentQualified flag is not true");
  }
  if (receipt.promotionEligible !== true) {
    reasons.push("receipt promotionEligible flag is not true");
  }

  // Mandatory checks object: every required predicate must be strictly true.
  const checks = receipt.checks;
  if (!checks || typeof checks !== "object" || Array.isArray(checks)) {
    reasons.push("receipt checks object is missing");
  } else {
    for (const key of REQUIRED_COMBINED_CHECKS) {
      if (checks[key] !== true) {
        reasons.push(`required qualification check did not pass: ${key} (${String(checks[key])})`);
      }
    }
  }

  // Mandatory candidate provenance (never optional).
  const candidate = receipt.candidate;
  const metadata = candidate?.metadata;
  const buildId = candidate?.buildId;
  const sourceGitSha = candidate?.sourceGitSha ?? metadata?.gitSha;
  const contentSha256 = metadata?.contentSha256 ?? candidate?.contentSha256;
  const artifactPath = candidate?.artifactPath;

  if (!isNonEmptyString(buildId) || !/^[A-Za-z0-9._-]+$/.test(buildId)) {
    reasons.push(`candidate buildId is missing or invalid: ${String(buildId ?? "missing")}`);
  }
  if (!isNonEmptyString(artifactPath)) {
    reasons.push("candidate artifactPath is missing");
  }
  if (!isGitSha(candidate?.sourceGitSha)) {
    reasons.push(`candidate sourceGitSha is missing or invalid: ${String(candidate?.sourceGitSha ?? "missing")}`);
  }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    reasons.push("candidate metadata is missing");
  } else {
    if (metadata.buildId !== buildId) {
      reasons.push(`candidate metadata buildId ${String(metadata.buildId)} does not match ${String(buildId)}`);
    }
    if (!isGitSha(metadata.gitSha)) {
      reasons.push(`candidate metadata gitSha is missing or invalid: ${String(metadata.gitSha ?? "missing")}`);
    } else if (isGitSha(candidate?.sourceGitSha) && metadata.gitSha !== candidate.sourceGitSha) {
      reasons.push("candidate metadata gitSha does not match candidate sourceGitSha");
    }
    if (!isHexSha(metadata.contentSha256, 16)) {
      reasons.push("candidate metadata contentSha256 is missing or invalid");
    }
    if (Number(metadata.gitDirty) !== 0) {
      reasons.push(`candidate metadata gitDirty must be 0 (got ${String(metadata.gitDirty)})`);
    }
  }

  // Source provenance consistency.
  const source = receipt.source;
  if (!source || typeof source !== "object") {
    reasons.push("receipt source provenance is missing");
  } else {
    if (source.unchanged !== true) {
      reasons.push("receipt source.unchanged is not true");
    }
    if (!isGitSha(source.final?.gitSha)) {
      reasons.push("receipt source.final.gitSha is missing or invalid");
    } else if (isGitSha(sourceGitSha) && source.final.gitSha !== sourceGitSha) {
      reasons.push("receipt source.final.gitSha does not match candidate sourceGitSha");
    }
    if (!Array.isArray(source.final?.dirtyPaths) || source.final.dirtyPaths.length !== 0) {
      reasons.push("receipt source.final.dirtyPaths must be an empty array");
    }
  }

  // K-REV-049: Require and independently re-validate underlying evidence
  // payloads + their SHA-256 digests. Projected summary flags alone are
  // never sufficient publication authority.
  const raw = receipt.underlyingEvidence;
  const digests = receipt.evidenceDigests;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    reasons.push("receipt underlyingEvidence is missing (projected summaries cannot authorize publication)");
  } else if (!digests || typeof digests !== "object" || Array.isArray(digests)) {
    reasons.push("receipt evidenceDigests is missing");
  } else {
    for (const key of REQUIRED_UNDERLYING_EVIDENCE_KEYS) {
      if (!raw[key] || typeof raw[key] !== "object") {
        reasons.push(`underlying evidence "${key}" is missing`);
        continue;
      }
      const expectedDigest = computeEvidenceDigest(raw[key]);
      if (!isHexSha(digests[key], 64) || digests[key] !== expectedDigest) {
        reasons.push(`underlying evidence "${key}" digest is missing or does not match payload`);
      }
    }

    // 1. Re-validate underlying fault matrix.
    if (raw.faultMatrix && typeof raw.faultMatrix === "object") {
      const fm = validateBetaFaultMatrix(raw.faultMatrix, { candidateBuildId: buildId });
      if (!fm.valid) {
        reasons.push(`underlying faultMatrix failed validation (missing=${fm.missing.join(",")}, buildMatches=${fm.buildMatches})`);
      }
    }

    // 2. Re-validate underlying soak report.
    if (raw.soak && typeof raw.soak === "object") {
      const sk = validateBetaSoakEvidence(raw.soak, {
        candidateBuildId: buildId,
        sourceSha: sourceGitSha,
      });
      if (!sk.valid) {
        reasons.push(`underlying soak failed validation: ${sk.reasons.join("; ")}`);
      }
    }

    // 3. Re-validate underlying deployment uptime receipt bound to the soak subject/gen/instance.
    if (raw.deploymentUptime && typeof raw.deploymentUptime === "object") {
      const up = validateBetaDeploymentUptimeReceipt(raw.deploymentUptime, {
        candidateBuildId: buildId,
        sourceSha: sourceGitSha,
        contentSha256,
        minimumCheckedAt: raw.soak?.finishedAt,
        requireSubjectBinding: true,
        expectedServiceName: raw.soak?.deploymentSubject?.serviceName ?? "__undeclared__",
        expectedStateDirectory: raw.soak?.deploymentSubject?.stateDirectory ?? "__undeclared__",
        expectedGenerationId: raw.soak?.snapshots?.finished?.generationId,
        expectedInstanceId: raw.soak?.snapshots?.finished?.instanceId,
      });
      if (!up.valid) {
        reasons.push(`underlying deploymentUptime failed validation: ${up.reasons.join("; ")}`);
      }
    }

    // 4. Re-validate underlying external catalog receipt.
    if (raw.externalCatalog && typeof raw.externalCatalog === "object") {
      const expectedMcpVersion = typeof metadata?.version === "string" && typeof metadata?.contentSha256 === "string"
        ? `${metadata.version}+${metadata.contentSha256}`
        : undefined;
      const ec = validateBetaExternalCatalogReceipt(raw.externalCatalog, {
        candidateBuildId: buildId,
        expectedMcpVersion,
        soak: raw.soak,
      });
      if (!ec.valid) {
        reasons.push(`underlying externalCatalog failed validation (${ec.hostRegistrationReason ?? ec.reason ?? "unverified"})`);
      }
    }

    // 5. Re-validate underlying operational receipts report.
    if (raw.operationalReceipts && typeof raw.operationalReceipts === "object") {
      const op = validateOperationalReceiptReport(raw.operationalReceipts, {
        candidateBuildId: buildId,
        expectedToolSurfaceVersion: metadata?.toolSurfaceVersion,
        expectedWorkspaceAppBuildId: metadata?.workspaceAppBuildId || undefined,
        nowMs: options.nowMs,
      });
      if (!op.valid) {
        reasons.push(`underlying operationalReceipts failed validation: ${op.reasons.join("; ")}`);
      }
    }
  }

  // Caller-supplied expected identity bindings.
  if (options.expectedBuildId && buildId !== options.expectedBuildId) {
    reasons.push(`receipt candidate buildId ${String(buildId ?? "missing")} does not match expected ${options.expectedBuildId}`);
  }
  if (options.expectedSourceSha && sourceGitSha !== options.expectedSourceSha) {
    reasons.push(`receipt sourceGitSha ${String(sourceGitSha ?? "missing")} does not match expected ${options.expectedSourceSha}`);
  }
  if (options.expectedContentSha256 && contentSha256 !== options.expectedContentSha256) {
    reasons.push("receipt contentSha256 does not match expected candidate contentSha256");
  }

  return {
    valid: reasons.length === 0,
    reasons,
    candidate: {
      buildId,
      sourceGitSha,
      contentSha256,
      artifactPath,
    },
  };
}
