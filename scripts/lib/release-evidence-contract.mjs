// K-REV-039: shared, strict, versioned release evidence validator.
//
// Used by beta-gate-final.mjs, release-verify.mjs, release-bundle.mjs,
// package-stage.mjs, and publication workflows. A self-declared
// `qualified: true` is NEVER sufficient publication authority: every mandatory
// provenance field, qualification predicate, and cross-receipt binding must be
// present and consistent.
export const RELEASE_RECEIPT_KIND = "kontrol-beta-qualification";
export const RELEASE_RECEIPT_VERSION = 2;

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

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isHexSha(value, minLength = 16) {
  return typeof value === "string" && /^[a-f0-9]+$/i.test(value) && value.length >= minLength;
}

function isGitSha(value) {
  return typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
}

/**
 * Validate a combined qualification receipt against the strict v2 release
 * evidence contract. Fails closed on any missing provenance, omitted/false
 * predicate, unsupported version, or cross-receipt mismatch.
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

  // Soak cross-receipt consistency.
  const soak = receipt.soak;
  if (!soak || typeof soak !== "object") {
    reasons.push("receipt soak evidence is missing");
  } else {
    if (soak.status !== "passed") reasons.push(`soak status is ${String(soak.status ?? "missing")}, expected "passed"`);
    if (soak.identity !== true) reasons.push("soak.identity is not true");
    if (soak.assertionsPass !== true) reasons.push("soak.assertionsPass is not true");
    if (soak.windowValid !== true) reasons.push("soak.windowValid is not true");
    if (isNonEmptyString(buildId) && soak.expectedBuildId !== buildId) {
      reasons.push("soak.expectedBuildId does not match candidate buildId");
    }
    if (!isNonEmptyString(soak.started?.generationId) || !isNonEmptyString(soak.finished?.generationId)) {
      reasons.push("soak started/finished generationId is missing");
    } else if (soak.started.generationId !== soak.finished.generationId) {
      reasons.push("soak generationId changed between start and finish");
    }
    if (!isNonEmptyString(soak.started?.instanceId) || !isNonEmptyString(soak.finished?.instanceId)) {
      reasons.push("soak started/finished instanceId is missing");
    } else if (soak.started.instanceId !== soak.finished.instanceId) {
      reasons.push("soak instanceId changed between start and finish");
    }
  }

  // Deployment uptime cross-receipt consistency.
  const uptime = receipt.deploymentUptime;
  if (!uptime || typeof uptime !== "object") {
    reasons.push("receipt deploymentUptime evidence is missing");
  } else {
    if (uptime.valid !== true) reasons.push("deploymentUptime.valid is not true");
    if (uptime.qualified !== true) reasons.push("deploymentUptime.qualified is not true");
    if (isNonEmptyString(buildId) && uptime.deployment?.buildId !== buildId) {
      reasons.push("deploymentUptime.deployment.buildId does not match candidate buildId");
    }
    if (isGitSha(sourceGitSha) && uptime.deployment?.sourceSha !== sourceGitSha) {
      reasons.push("deploymentUptime.deployment.sourceSha does not match candidate sourceGitSha");
    }
    if (isHexSha(contentSha256, 16) && uptime.deployment?.contentSha256 !== contentSha256) {
      reasons.push("deploymentUptime.deployment.contentSha256 does not match candidate contentSha256");
    }
    if (isNonEmptyString(soak?.finished?.generationId) && uptime.deployment?.generationId !== soak.finished.generationId) {
      reasons.push("deploymentUptime generationId does not match soak finished generationId");
    }
    if (isNonEmptyString(soak?.finished?.instanceId) && uptime.deployment?.instanceId !== soak.finished.instanceId) {
      reasons.push("deploymentUptime instanceId does not match soak finished instanceId");
    }
  }

  // External host catalog cross-receipt consistency.
  const externalCatalog = receipt.externalCatalog;
  if (!externalCatalog || typeof externalCatalog !== "object") {
    reasons.push("receipt externalCatalog evidence is missing");
  } else {
    if (externalCatalog.freshForDeployedCandidate !== true) {
      reasons.push("externalCatalog.freshForDeployedCandidate is not true");
    }
    if (isNonEmptyString(buildId) && externalCatalog.expectedBuildId !== buildId) {
      reasons.push("externalCatalog.expectedBuildId does not match candidate buildId");
    }
  }

  // Operational receipts cross-receipt consistency (K-REV-038).
  const operational = receipt.operationalReceipts;
  if (!operational || typeof operational !== "object") {
    reasons.push("receipt operationalReceipts evidence is missing");
  } else {
    if (operational.valid !== true) reasons.push("operationalReceipts.valid is not true");
    if (operational.qualified !== true) reasons.push("operationalReceipts.qualified is not true");
    if (isNonEmptyString(buildId) && operational.buildId !== buildId) {
      reasons.push("operationalReceipts.buildId does not match candidate buildId");
    }
    if (!isHexSha(operational.contentSha256, 64)) {
      reasons.push("operationalReceipts.contentSha256 digest is missing or invalid");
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
