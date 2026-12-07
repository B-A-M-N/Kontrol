// The assertions required for the stable-beta continuity workload. Keep this
// contract independent from the runner so qualification cannot be satisfied
// by an incomplete hand-written receipt.
export const REQUIRED_BETA_SOAK_ASSERTIONS = Object.freeze([
  "noUnexpectedCoreRestarts",
  "noUnexpectedSupervisorRestarts",
  "noUnexpectedTunnelRestarts",
  "noUnexpectedAdapterRestarts",
  "noRestartFailures",
  "noOrphanedApprovals",
  "noPendingApprovalRows",
  "noLivePolicyWaiters",
  "noLeakedProcessSessions",
  "diagnosticsContract",
  "tunnelEndpointsHealthy",
  "databaseIntegrityHealthy",
  "noMaintenanceError",
  "schemaConsistent",
  "buildIdentityConsistent",
  "sourceIdentityConsistent",
  "continuityBounded",
  "resourceAdmissionRecovered",
  "expiredHandlerAccounting",
  "approvalContinuityCapable",
  // P1: the trusted-conversation continuity workload must actually run and
  // recover durable state across transport replacement — not merely re-run
  // tools/list on a fresh transport.
  "conversationContinuityProven",
  // K-REV-031B: the soak's owned transport registry proves bounded cleanup.
  "transportsReclaimed",
  // K-REV-031C: explicit runtime generation identity throughout the run, and
  // no unclassified (unknown-cause) failures — unknown failures block.
  "generationIdentityPresent",
  "noUnclassifiedFailures",
  // K-REV-031C: measured elapsed duration satisfies the declared window.
  "measuredDurationMeetsPolicy",
  // The soak is tied to a code-gate receipt that passed the mission outcome
  // loop scenario for this exact immutable build.
  "supervisedMissionLoopQualified",
]);

export const REQUIRED_BETA_FAULT_CASES = Object.freeze([
  "supervised-mission-loop",
]);

export const MINIMUM_DEPLOYMENT_UPTIME_MS = 12 * 60 * 60_000;

export const REQUIRED_SUPERVISOR_COUNTERS = Object.freeze([
  "coreRestarts",
  "totalRestartCount",
  "tunnelRestarts",
  "adapterRestarts",
  "totalRestartFailures",
]);

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * K-REV-043: independently derive soak qualification from raw recorded
 * observations rather than trusting self-reported booleans alone. Missing
 * required observations produce a non-passing ("inconclusive" or "failed")
 * result and can never pass by defaulting to zero or being omitted.
 */
export function validateBetaSoakEvidence(soak, options = {}) {
  const reasons = [];
  let inconclusive = false;

  if (!soak || typeof soak !== "object" || Array.isArray(soak)) {
    return {
      valid: false,
      verdict: "failed",
      timestampsValid: false,
      buildMatches: false,
      sourceMatches: false,
      generationConsistent: false,
      supervisorCountersValid: false,
      durationValid: false,
      assertionsValid: false,
      missingAssertions: [...REQUIRED_BETA_SOAK_ASSERTIONS],
      invalidAssertions: [],
      reasons: ["missing or unreadable soak report"],
    };
  }

  if (soak.status !== "passed") {
    reasons.push(`soak terminal status is ${String(soak.status ?? "missing")}, expected "passed"`);
  }
  if (soak.monitoring?.diagnosticsRequired === false || soak.monitoring?.tunnelRequired === false) {
    reasons.push("soak skipped required diagnostics or tunnel monitoring");
  }
  if (soak.soakAdmission?.releaseIneligible === true || soak.soakAdmission?.mode === "diagnostic") {
    reasons.push("soak was admitted as diagnostic-only and is permanently ineligible for release promotion");
  }
  if (soak.soakAdmission?.admitted !== true) {
    reasons.push("soak receipt carries no valid admission decision");
  }

  // Timestamps and measured duration.
  const startedAtMs = Date.parse(soak.startedAt ?? "");
  const finishedAtMs = Date.parse(soak.finishedAt ?? "");
  const timestampsValid = Number.isFinite(startedAtMs)
    && Number.isFinite(finishedAtMs)
    && finishedAtMs >= startedAtMs;
  if (!timestampsValid) {
    reasons.push("soak startedAt/finishedAt timestamps are missing or invalid");
  }

  let durationValid = false;
  const minimumDurationMs = Number.isFinite(options.minimumDurationMs)
    ? options.minimumDurationMs
    : 60 * 60_000;
  const requestedHours = Number(soak.requestedHours);
  if (!Number.isFinite(requestedHours) || requestedHours <= 0) {
    inconclusive = true;
    reasons.push("soak requestedHours is missing or non-positive");
  } else if (requestedHours * 60 * 60_000 < minimumDurationMs) {
    reasons.push(`soak requestedHours (${requestedHours}h) is below minimum continuity workload policy duration (${minimumDurationMs / 3_600_000}h)`);
  } else if (timestampsValid) {
    const elapsedMs = finishedAtMs - startedAtMs;
    const requiredMs = Math.max(requestedHours * 60 * 60_000, minimumDurationMs) * 0.99;
    durationValid = elapsedMs >= requiredMs;
    if (!durationValid) {
      reasons.push(`soak measured duration ${elapsedMs}ms is below required ${Math.round(requiredMs)}ms`);
    }
  }

  // K-REV-052: independently enforce continuity workload policy from raw
  // counters (never trusting assertions.* booleans alone).
  let continuityPolicyValid = true;
  if (!isFiniteNumber(soak.reconnects) || soak.reconnects <= 0) {
    continuityPolicyValid = false;
    reasons.push("continuity policy violated: soak recorded zero or missing transport reconnects");
  }
  if (!isFiniteNumber(soak.conversationContinuityRuns) || soak.conversationContinuityRuns <= 0) {
    continuityPolicyValid = false;
    reasons.push("continuity policy violated: soak recorded zero or missing conversationContinuityRuns");
  } else if (!isFiniteNumber(soak.conversationContinuitySuccesses) || soak.conversationContinuitySuccesses !== soak.conversationContinuityRuns) {
    continuityPolicyValid = false;
    reasons.push("continuity policy violated: conversationContinuitySuccesses did not match conversationContinuityRuns");
  }
  if (!isFiniteNumber(soak.approvalResumes) || soak.approvalResumes <= 0) {
    continuityPolicyValid = false;
    reasons.push("continuity policy violated: soak recorded zero or missing approvalResumes");
  }
  if (!isFiniteNumber(soak.approvalResumeFailures) || soak.approvalResumeFailures !== 0) {
    continuityPolicyValid = false;
    reasons.push(`continuity policy violated: approvalResumeFailures is missing or non-zero (${String(soak.approvalResumeFailures)})`);
  }
  if (!isFiniteNumber(soak.approvalForeignDenials) || soak.approvalForeignDenials <= 0) {
    continuityPolicyValid = false;
    reasons.push("continuity policy violated: soak recorded zero or missing approvalForeignDenials (negative isolation unproven)");
  }
  if (!isFiniteNumber(soak.tunnelChecks) || soak.tunnelChecks <= 0 || !isFiniteNumber(soak.tunnelFailures) || soak.tunnelFailures !== 0) {
    continuityPolicyValid = false;
    reasons.push("continuity policy violated: tunnelChecks/tunnelFailures did not prove healthy tunnel");
  }
  if (!isFiniteNumber(soak.sseProbeRuns) || soak.sseProbeRuns <= 0 || !isFiniteNumber(soak.sseProbeFailures) || soak.sseProbeFailures !== 0) {
    continuityPolicyValid = false;
    reasons.push("continuity policy violated: sseProbeRuns/sseProbeFailures did not prove healthy SSE probes");
  }
  if (!isFiniteNumber(soak.workspaceAppResourceReads) || soak.workspaceAppResourceReads <= 0) {
    continuityPolicyValid = false;
    reasons.push("continuity policy violated: soak recorded zero or missing workspaceAppResourceReads");
  }

  // Iteration & failure counters (K-REV-057: internally consistent accounting).
  if (!isFiniteNumber(soak.iterations) || soak.iterations < 2) {
    inconclusive = true;
    reasons.push(`soak recorded insufficient or missing iterations (${String(soak.iterations)}, minimum 2)`);
  }
  if (!isFiniteNumber(soak.successes) || soak.successes <= 0) {
    inconclusive = true;
    reasons.push("soak recorded zero or missing successes");
  }
  if (!isFiniteNumber(soak.failures) || soak.failures !== 0) {
    reasons.push(`soak recorded non-zero or missing failures (${String(soak.failures)})`);
  }
  if (isFiniteNumber(soak.iterations) && isFiniteNumber(soak.successes) && isFiniteNumber(soak.failures)
      && (soak.successes + soak.failures !== soak.iterations)) {
    reasons.push(`soak accounting mismatch: successes (${soak.successes}) + failures (${soak.failures}) !== iterations (${soak.iterations})`);
  }
  if (isFiniteNumber(soak.transientFailures) && isFiniteNumber(soak.failures) && soak.transientFailures > soak.failures) {
    reasons.push(`soak accounting mismatch: transientFailures (${soak.transientFailures}) > failures (${soak.failures})`);
  }
  if (isFiniteNumber(soak.staleRouteFailures) && isFiniteNumber(soak.failures) && soak.staleRouteFailures > soak.failures) {
    reasons.push(`soak accounting mismatch: staleRouteFailures (${soak.staleRouteFailures}) > failures (${soak.failures})`);
  }
  if (Number(soak.failureClasses?.unclassified ?? 0) !== 0) {
    reasons.push("soak recorded unclassified failures");
  }

  // Snapshots: exact nonempty start/end build, source, generation, and instance.
  const started = soak.snapshots?.started;
  const finished = soak.snapshots?.finished;
  if (!started || !finished) {
    inconclusive = true;
    reasons.push("soak started or finished diagnostic snapshot is missing");
  }

  const candidateBuildId = options.candidateBuildId;
  const buildMatches = Boolean(
    candidateBuildId
    && soak.expectedBuildId === candidateBuildId
    && started?.buildId === candidateBuildId
    && finished?.buildId === candidateBuildId,
  );
  if (candidateBuildId && !buildMatches) {
    reasons.push("soak build identity does not match candidate buildId");
  }

  const sourceSha = options.sourceSha;
  const sourceMatches = Boolean(
    isNonEmptyString(started?.gitSha)
    && isNonEmptyString(finished?.gitSha)
    && started.gitSha === finished.gitSha
    && (!sourceSha || started.gitSha === sourceSha)
    && Number(finished?.gitDirty ?? 0) === 0,
  );
  if (!sourceMatches) {
    reasons.push("soak source gitSha is missing, mismatched, or dirty");
  }

  // Generation and instance identity: must be nonempty at start AND finish,
  // equal to each other, and unchanged across any intermediate observations.
  let generationConsistent = true;
  if (!isNonEmptyString(started?.generationId)) {
    generationConsistent = false;
    inconclusive = true;
    reasons.push("soak starting generationId is missing");
  }
  if (!isNonEmptyString(finished?.generationId)) {
    generationConsistent = false;
    inconclusive = true;
    reasons.push("soak ending generationId is missing");
  }
  if (isNonEmptyString(started?.generationId) && isNonEmptyString(finished?.generationId)
      && started.generationId !== finished.generationId) {
    generationConsistent = false;
    reasons.push(`soak generationId changed mid-soak (${started.generationId} -> ${finished.generationId})`);
  }
  if (!isNonEmptyString(started?.instanceId)) {
    generationConsistent = false;
    inconclusive = true;
    reasons.push("soak starting instanceId is missing");
  }
  if (!isNonEmptyString(finished?.instanceId)) {
    generationConsistent = false;
    inconclusive = true;
    reasons.push("soak ending instanceId is missing");
  }
  if (isNonEmptyString(started?.instanceId) && isNonEmptyString(finished?.instanceId)
      && started.instanceId !== finished.instanceId) {
    generationConsistent = false;
    reasons.push(`soak instanceId changed mid-soak (${started.instanceId} -> ${finished.instanceId})`);
  }
  // K-REV-057: intermediate generation/instance observation arrays and
  // sampling coverage are mandatory (no longer optional).
  if (!Array.isArray(soak.observedGenerationIds) || soak.observedGenerationIds.filter(isNonEmptyString).length === 0) {
    generationConsistent = false;
    inconclusive = true;
    reasons.push("soak observedGenerationIds is missing or empty");
  } else {
    const distinct = [...new Set(soak.observedGenerationIds.filter(isNonEmptyString))];
    if (distinct.length > 1 || (distinct.length === 1 && isNonEmptyString(started?.generationId) && distinct[0] !== started.generationId)) {
      generationConsistent = false;
      reasons.push(`soak observed multiple or mismatched generationIds: ${distinct.join(", ")}`);
    }
  }
  if (!Array.isArray(soak.observedInstanceIds) || soak.observedInstanceIds.filter(isNonEmptyString).length === 0) {
    generationConsistent = false;
    inconclusive = true;
    reasons.push("soak observedInstanceIds is missing or empty");
  } else {
    const distinct = [...new Set(soak.observedInstanceIds.filter(isNonEmptyString))];
    if (distinct.length > 1 || (distinct.length === 1 && isNonEmptyString(started?.instanceId) && distinct[0] !== started.instanceId)) {
      generationConsistent = false;
      reasons.push(`soak observed multiple or mismatched instanceIds: ${distinct.join(", ")}`);
    }
  }
  if (!isFiniteNumber(soak.observationSamples) || soak.observationSamples < 2) {
    inconclusive = true;
    reasons.push(`soak observationSamples is missing or insufficient (${String(soak.observationSamples)}, minimum 2)`);
  }

  // Required supervisor restart counters: missing observations MUST NOT default
  // to zero and pass.
  let supervisorCountersValid = true;
  if (!started?.supervisor || !finished?.supervisor) {
    supervisorCountersValid = false;
    inconclusive = true;
    reasons.push("required supervisor diagnostic counters are missing from soak snapshots");
  } else {
    for (const key of REQUIRED_SUPERVISOR_COUNTERS) {
      const startVal = started.supervisor[key];
      const finishVal = finished.supervisor[key];
      if (!isFiniteNumber(startVal) || !isFiniteNumber(finishVal)) {
        supervisorCountersValid = false;
        inconclusive = true;
        reasons.push(`required supervisor counter ${key} is missing or non-numeric`);
      } else if (finishVal - startVal !== 0) {
        supervisorCountersValid = false;
        reasons.push(`supervisor counter ${key} incremented during soak (${startVal} -> ${finishVal})`);
      }
    }
  }

  // K-REV-051 / K-REV-052: independently validate finished snapshot health
  // diagnostics without zero-normalizing absent counters.
  if (finished) {
    if (finished.diagnosticsContract !== true) {
      inconclusive = true;
      reasons.push("finished soak snapshot diagnosticsContract is not true");
    }
    if (finished.databaseIntegrity?.ok !== true || finished.databaseIntegrity?.status !== "healthy" || finished.databaseIntegrity?.timedOut === true) {
      reasons.push("finished soak snapshot databaseIntegrity is not healthy");
    }
    if (!isFiniteNumber(finished.schema) || !isFiniteNumber(finished.schemaExpected) || finished.schema !== finished.schemaExpected) {
      inconclusive = true;
      reasons.push("finished soak snapshot schema/schemaExpected is missing or mismatched");
    }
    for (const key of ["orphanedPendingApprovals", "pendingApprovalRows", "activePolicyWaiters"]) {
      const val = finished.sessions?.[key];
      if (!isFiniteNumber(val)) {
        inconclusive = true;
        reasons.push(`finished soak snapshot sessions.${key} is missing`);
      } else if (val !== 0) {
        reasons.push(`finished soak snapshot sessions.${key} is non-zero (${val})`);
      }
    }
    if (!isFiniteNumber(started?.sessions?.logicalContinuity) || !isFiniteNumber(finished.sessions?.logicalContinuity)) {
      inconclusive = true;
      reasons.push("soak snapshot sessions.logicalContinuity is missing");
    } else if (finished.sessions.logicalContinuity > started.sessions.logicalContinuity + 1) {
      reasons.push(`logicalContinuity grew unbounded (${started.sessions.logicalContinuity} -> ${finished.sessions.logicalContinuity})`);
    }
    if (!isFiniteNumber(finished.processSessions?.running)) {
      inconclusive = true;
      reasons.push("finished soak snapshot processSessions.running is missing");
    } else if (finished.processSessions.running !== 0) {
      reasons.push(`finished soak snapshot has leaked processSessions (${finished.processSessions.running})`);
    }
    if (finished.maintenance?.lastError) {
      reasons.push(`finished soak snapshot recorded maintenance error: ${String(finished.maintenance.lastError)}`);
    }
  }

  // Assertions object: must be present, non-empty, and all required assertions true.
  const assertionCheck = validateBetaSoakAssertions(soak.assertions);
  if (!assertionCheck.valid) {
    if (assertionCheck.missing.length > 0) {
      reasons.push(`missing or false soak assertions: ${assertionCheck.missing.join(", ")}`);
    }
    if (assertionCheck.invalid.length > 0) {
      reasons.push(`invalid non-boolean soak assertions: ${assertionCheck.invalid.join(", ")}`);
    }
  }

  const valid = reasons.length === 0;
  return {
    valid,
    verdict: valid ? "passed" : (inconclusive ? "inconclusive" : "failed"),
    timestampsValid,
    buildMatches: candidateBuildId ? buildMatches : true,
    sourceMatches,
    generationConsistent,
    supervisorCountersValid,
    continuityPolicyValid,
    durationValid,
    assertionsValid: assertionCheck.valid,
    missingAssertions: assertionCheck.missing,
    invalidAssertions: assertionCheck.invalid,
    reasons,
  };
}

export function validateBetaDeploymentUptimeReceipt(receipt, options = {}) {
  const checkedAtMs = Date.parse(receipt?.checkedAt ?? "");
  const startedAtMs = Date.parse(receipt?.startedAt ?? "");
  const uptimeMs = Number(receipt?.uptimeMs);
  const checks = receipt?.checks;
  const minimumUptimeMs = Number(receipt?.policy?.minimumUptimeMs);
  const minimumCheckedAtMs = Date.parse(options.minimumCheckedAt ?? "");
  const reasons = [];
  if (receipt?.kind !== "kontrol-deployment-uptime-qualification") reasons.push("wrong receipt kind");
  if (receipt?.status !== "qualified" || receipt?.qualified !== true) reasons.push("receipt is not qualified");
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(checkedAtMs)) reasons.push("invalid uptime timestamps");
  if (!Number.isFinite(minimumUptimeMs) || !Number.isFinite(uptimeMs)) reasons.push("reported uptime is invalid");
  else if (minimumUptimeMs < MINIMUM_DEPLOYMENT_UPTIME_MS || uptimeMs < MINIMUM_DEPLOYMENT_UPTIME_MS) reasons.push("deployment uptime is below 12 hours");
  if (Number.isFinite(startedAtMs) && Number.isFinite(checkedAtMs) && Number.isFinite(uptimeMs)
      && (checkedAtMs < startedAtMs + MINIMUM_DEPLOYMENT_UPTIME_MS
        || Math.abs(uptimeMs - (checkedAtMs - startedAtMs)) > 60_000)) reasons.push("reported uptime does not match the generation timestamps");
  if (Number.isFinite(minimumCheckedAtMs) && checkedAtMs < minimumCheckedAtMs) reasons.push("uptime receipt predates the completed continuity workload");
  if (checkedAtMs > Date.now() + 60_000 || checkedAtMs < Date.now() - 24 * 60 * 60_000) reasons.push("uptime receipt is outside the current 24-hour window");
  if (options.candidateBuildId && receipt?.deployment?.buildId !== options.candidateBuildId) reasons.push("candidate buildId mismatch");
  if (options.sourceSha && receipt?.deployment?.sourceSha !== options.sourceSha) reasons.push("source SHA mismatch");
  if (options.contentSha256 && receipt?.deployment?.contentSha256 !== options.contentSha256) reasons.push("artifact content identity mismatch");
  if (typeof receipt?.deployment?.generationId !== "string" || receipt.deployment.generationId.length === 0) reasons.push("generation identity is missing");
  if (typeof receipt?.deployment?.instanceId !== "string" || receipt.deployment.instanceId.length === 0) reasons.push("deployment instance identity is missing");
  for (const key of ["serviceActive", "runtimeIdentityMatchesLock", "installedReleaseMatchesRuntime", "serverProcessLive", "launcherProcessLive", "coreReady", "operationalReady"]) {
    if (checks?.[key] !== true) reasons.push(`required live check failed: ${key}`);
  }
  if (typeof receipt?.workflow?.repository !== "string" || !receipt.workflow.repository) reasons.push("GitHub workflow identity is missing");
  if (typeof receipt?.workflow?.runId !== "string" || !receipt.workflow.runId) reasons.push("GitHub workflow run identity is missing");
  // K-REV-030 / K-REV-043: the uptime receipt must describe the SAME
  // deployment subject (service + state directory) and the SAME runtime
  // generation/instance that endured the continuity workload. When
  // requireSubjectBinding is set, missing expected values fail closed instead
  // of being skipped.
  if (options.requireSubjectBinding) {
    if (!isNonEmptyString(options.expectedServiceName)) reasons.push("expected deployment serviceName is missing");
    if (!isNonEmptyString(options.expectedStateDirectory)) reasons.push("expected deployment stateDirectory is missing");
    if (!isNonEmptyString(options.expectedGenerationId)) reasons.push("expected deployment generationId is missing");
    if (!isNonEmptyString(options.expectedInstanceId)) reasons.push("expected deployment instanceId is missing");
  }
  if (options.expectedServiceName && receipt?.subject?.serviceName !== options.expectedServiceName) {
    reasons.push(`deployment subject mismatch: uptime receipt names ${receipt?.subject?.serviceName ?? "(none)"}, soak declares ${options.expectedServiceName}`);
  }
  if (options.expectedStateDirectory && receipt?.subject?.stateDirectory !== options.expectedStateDirectory) {
    reasons.push("deployment state directory differs from the soak's declared subject");
  }
  if (options.expectedGenerationId && receipt?.deployment?.generationId !== options.expectedGenerationId) {
    reasons.push("uptime generation differs from the generation that underwent the soak");
  }
  if (options.expectedInstanceId && receipt?.deployment?.instanceId !== options.expectedInstanceId) {
    reasons.push("uptime deployment instance differs from the soak's deployment instance");
  }
  if (options.expectedEnvironment && receipt?.subject?.environment !== options.expectedEnvironment) {
    reasons.push(`deployment environment mismatch: uptime receipt is ${receipt?.subject?.environment ?? "(none)"}, expected ${options.expectedEnvironment}`);
  }
  return { valid: reasons.length === 0, reasons, startedAtMs, checkedAtMs, uptimeMs };
}

export function validateBetaFaultMatrix(matrix, options = {}) {
  const missing = REQUIRED_BETA_FAULT_CASES.filter((id) =>
    !Array.isArray(matrix?.cases) || !matrix.cases.some((testCase) => testCase?.id === id && testCase.passed === true),
  );
  const buildMatches = !options.candidateBuildId || matrix?.buildId === options.candidateBuildId;
  return {
    valid: matrix?.qualified === true && missing.length === 0 && buildMatches,
    missing,
    buildMatches,
  };
}

export function validateBetaSoakAssertions(assertions) {
  if (!assertions || typeof assertions !== "object" || Array.isArray(assertions)) {
    return { valid: false, missing: [...REQUIRED_BETA_SOAK_ASSERTIONS], invalid: [] };
  }
  const missing = REQUIRED_BETA_SOAK_ASSERTIONS.filter((key) => assertions[key] !== true);
  const invalid = Object.entries(assertions)
    .filter(([, value]) => value !== true && value !== false)
    .map(([key]) => key);
  return { valid: missing.length === 0 && invalid.length === 0, missing, invalid };
}
