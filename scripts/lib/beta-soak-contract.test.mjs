// K-REV-030/037 negative tests: the deployment-uptime receipt validator must
// reject cross-generation, cross-instance, and cross-subject evidence pooling.
// Run: node scripts/lib/beta-soak-contract.test.mjs
import assert from "node:assert/strict";
import {
  MINIMUM_DEPLOYMENT_UPTIME_MS,
  REQUIRED_BETA_SOAK_ASSERTIONS,
  validateBetaDeploymentUptimeReceipt,
  validateBetaSoakEvidence,
} from "../beta-soak-contract.mjs";

const now = Date.now();
const startedAt = new Date(now - MINIMUM_DEPLOYMENT_UPTIME_MS - 30 * 60_000).toISOString();
const checkedAt = new Date(now - 5 * 60_000).toISOString();

function baseReceipt(overrides = {}) {
  return {
    kind: "kontrol-deployment-uptime-qualification",
    schemaVersion: 2,
    status: "qualified",
    qualified: true,
    policy: { minimumUptimeMs: MINIMUM_DEPLOYMENT_UPTIME_MS },
    startedAt,
    checkedAt,
    uptimeMs: Date.parse(checkedAt) - Date.parse(startedAt),
    subject: {
      environment: "qualification",
      serviceName: "kontrol-qual-a.service",
      stateDirectory: "/home/op/.kontrol-qual-a",
    },
    deployment: {
      buildId: "build-aaa",
      contentSha256: "a".repeat(64),
      sourceSha: "b".repeat(40),
      generationId: "gen-1",
      instanceId: "srv_instance-1",
    },
    checks: {
      serviceActive: true,
      runtimeIdentityMatchesLock: true,
      installedReleaseMatchesRuntime: true,
      serverProcessLive: true,
      launcherProcessLive: true,
      coreReady: true,
      operationalReady: true,
    },
    workflow: { repository: "B-A-M-N/Kontrol", runId: "42", runAttempt: "1" },
    ...overrides,
  };
}

const happy = validateBetaDeploymentUptimeReceipt(baseReceipt(), {
  candidateBuildId: "build-aaa",
  expectedServiceName: "kontrol-qual-a.service",
  expectedStateDirectory: "/home/op/.kontrol-qual-a",
  expectedGenerationId: "gen-1",
  expectedInstanceId: "srv_instance-1",
});
assert.equal(happy.valid, true, `matching subject+generation+instance must validate: ${happy.reasons.join("; ")}`);

// Same build, DIFFERENT generation: cross-generation evidence pooling rejected.
const crossGeneration = validateBetaDeploymentUptimeReceipt(baseReceipt(), {
  candidateBuildId: "build-aaa",
  expectedGenerationId: "gen-2",
});
assert.equal(crossGeneration.valid, false, "different generation must be rejected");
assert.ok(crossGeneration.reasons.some((r) => r.includes("generation differs")));

// Same build, DIFFERENT deployment instance: rejected.
const crossInstance = validateBetaDeploymentUptimeReceipt(baseReceipt(), {
  candidateBuildId: "build-aaa",
  expectedInstanceId: "srv_instance-2",
});
assert.equal(crossInstance.valid, false, "different deployment instance must be rejected");
assert.ok(crossInstance.reasons.some((r) => r.includes("instance differs")));

// Same build, DIFFERENT service subject: rejected.
const crossService = validateBetaDeploymentUptimeReceipt(baseReceipt(), {
  expectedServiceName: "kontrol-core.service",
});
assert.equal(crossService.valid, false, "different service subject must be rejected");
assert.ok(crossService.reasons.some((r) => r.includes("deployment subject mismatch")));

// Same build, DIFFERENT state directory: rejected.
const crossState = validateBetaDeploymentUptimeReceipt(baseReceipt(), {
  expectedStateDirectory: "/home/op/.kontrol-prod",
});
assert.equal(crossState.valid, false, "different state directory must be rejected");
assert.ok(crossState.reasons.some((r) => r.includes("state directory differs")));

// Legacy receipt without a subject block fails when subject equality is
// required (the gate always passes the soak's declared subject).
const legacy = validateBetaDeploymentUptimeReceipt(baseReceipt({ subject: undefined }), {
  expectedServiceName: "kontrol-qual-a.service",
});
assert.equal(legacy.valid, false, "subject-less receipt cannot match a declared subject");

// No expected values (code-only gate): no subject enforcement, still valid.
const unenforced = validateBetaDeploymentUptimeReceipt(baseReceipt(), { candidateBuildId: "build-aaa" });
assert.equal(unenforced.valid, true, "without expected values no subject comparison is applied");

// K-REV-043: requireSubjectBinding=true fails closed when expected subject/gen/instance are omitted.
const missingBinding = validateBetaDeploymentUptimeReceipt(baseReceipt(), {
  candidateBuildId: "build-aaa",
  requireSubjectBinding: true,
});
assert.equal(missingBinding.valid, false, "requireSubjectBinding must fail when expected values are missing");

// K-REV-043: missing instanceId on uptime receipt fails closed.
const missingUptimeInstance = validateBetaDeploymentUptimeReceipt(
  baseReceipt({ deployment: { ...baseReceipt().deployment, instanceId: undefined } }),
  { candidateBuildId: "build-aaa" },
);
assert.equal(missingUptimeInstance.valid, false, "uptime receipt without instanceId must be rejected");

// ── K-REV-043 / K-REV-051 / K-REV-052: independent soak evidence validation ──
function baseSoak(overrides = {}) {
  const assertions = Object.fromEntries(REQUIRED_BETA_SOAK_ASSERTIONS.map((k) => [k, true]));
  const supervisor = {
    coreRestarts: 0,
    totalRestartCount: 0,
    tunnelRestarts: 0,
    adapterRestarts: 0,
    totalRestartFailures: 0,
  };
  const sessions = {
    current: 1,
    logicalContinuity: 1,
    activePolicyWaiters: 0,
    pendingApprovalRows: 0,
    orphanedPendingApprovals: 0,
  };
  return {
    status: "passed",
    startedAt: "2026-12-05T00:00:00.000Z",
    finishedAt: "2026-12-05T12:00:00.000Z",
    requestedHours: 12,
    iterations: 3700,
    successes: 3700,
    failures: 0,
    reconnects: 20,
    conversationContinuityRuns: 20,
    conversationContinuitySuccesses: 20,
    approvalResumes: 10,
    approvalResumeFailures: 0,
    approvalForeignDenials: 10,
    tunnelChecks: 20,
    tunnelFailures: 0,
    sseProbeRuns: 5,
    sseProbeFailures: 0,
    workspaceAppResourceReads: 12,
    expectedBuildId: "build-aaa",
    soakAdmission: { admitted: true, mode: "release", releaseIneligible: false },
    snapshots: {
      started: {
        buildId: "build-aaa",
        gitSha: "b".repeat(40),
        generationId: "gen-1",
        instanceId: "srv-1",
        supervisor,
        diagnosticsContract: true,
        schema: 163,
        schemaExpected: 163,
        databaseIntegrity: { ok: true, status: "healthy", timedOut: false },
        sessions: { ...sessions },
        processSessions: { running: 0, total: 0 },
        maintenance: { backlog: false },
      },
      finished: {
        buildId: "build-aaa",
        gitSha: "b".repeat(40),
        gitDirty: 0,
        generationId: "gen-1",
        instanceId: "srv-1",
        supervisor,
        diagnosticsContract: true,
        schema: 163,
        schemaExpected: 163,
        databaseIntegrity: { ok: true, status: "healthy", timedOut: false },
        sessions: { ...sessions },
        processSessions: { running: 0, total: 0 },
        maintenance: { backlog: false },
      },
    },
    observedGenerationIds: ["gen-1"],
    observedInstanceIds: ["srv-1"],
    observationSamples: 2,
    assertions,
    ...overrides,
  };
}

assert.equal(
  validateBetaSoakEvidence(baseSoak(), { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) }).valid,
  true,
  "complete soak evidence must pass",
);

// 1. missing starting generation
{
  const s = baseSoak();
  delete s.snapshots.started.generationId;
  const r = validateBetaSoakEvidence(s, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) });
  assert.equal(r.valid, false, "missing starting generationId must fail");
  assert.equal(r.verdict, "inconclusive");
}

// 2. missing ending instance
{
  const s = baseSoak();
  delete s.snapshots.finished.instanceId;
  const r = validateBetaSoakEvidence(s, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) });
  assert.equal(r.valid, false, "missing ending instanceId must fail");
  assert.equal(r.verdict, "inconclusive");
}

// 3. generation replacement mid-soak
{
  const s = baseSoak({ observedGenerationIds: ["gen-1", "gen-2"] });
  const r = validateBetaSoakEvidence(s, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) });
  assert.equal(r.valid, false, "generation replacement mid-soak must fail");
}

// 4. missing supervisor counters (must NOT default to 0)
{
  const s = baseSoak();
  delete s.snapshots.started.supervisor;
  const r = validateBetaSoakEvidence(s, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) });
  assert.equal(r.valid, false, "missing supervisor counters must fail");
  assert.equal(r.verdict, "inconclusive");
}

// 5. inconsistent elapsed duration
{
  const s = baseSoak({ finishedAt: "2026-12-05T05:40:00.000Z" });
  const r = validateBetaSoakEvidence(s, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) });
  assert.equal(r.valid, false, "inconsistent elapsed duration must fail");
  assert.equal(r.durationValid, false);
}

// 6. empty assertion object
{
  const s = baseSoak({ assertions: {} });
  const r = validateBetaSoakEvidence(s, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) });
  assert.equal(r.valid, false, "empty assertion object must fail");
}

// 7. incomplete terminal receipt (status: running)
{
  const s = baseSoak({ status: "running", assertions: {} });
  const r = validateBetaSoakEvidence(s, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) });
  assert.equal(r.valid, false, "running terminal receipt must fail");
}

// 8. K-REV-051: missing diagnostic counters must NOT normalize to zero
{
  const s = baseSoak();
  delete s.snapshots.finished.sessions.pendingApprovalRows;
  const r = validateBetaSoakEvidence(s, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) });
  assert.equal(r.valid, false, "missing pendingApprovalRows must fail");
  assert.equal(r.verdict, "inconclusive");

  const s2 = baseSoak();
  delete s2.snapshots.finished.processSessions.running;
  const r2 = validateBetaSoakEvidence(s2, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) });
  assert.equal(r2.valid, false, "missing processSessions.running must fail");
  assert.equal(r2.verdict, "inconclusive");

  const s3 = baseSoak();
  delete s3.snapshots.finished.schema;
  const r3 = validateBetaSoakEvidence(s3, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) });
  assert.equal(r3.valid, false, "missing schema must fail");
  assert.equal(r3.verdict, "inconclusive");
}

// 9. K-REV-052: continuity policy enforcement (sub-1h window, zero reconnects,
// zero foreign denials, zero SSE probes, zero resource reads)
{
  const shortSoak = baseSoak({ requestedHours: 0.1, finishedAt: "2026-12-05T00:06:00.000Z" });
  assert.equal(
    validateBetaSoakEvidence(shortSoak, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) }).valid,
    false,
    "sub-1h soak must fail continuity workload duration policy",
  );
  for (const [label, override] of [
    ["zero reconnects", { reconnects: 0 }],
    ["zero foreign denials", { approvalForeignDenials: 0 }],
    ["zero sseProbeRuns", { sseProbeRuns: 0 }],
    ["zero workspaceAppResourceReads", { workspaceAppResourceReads: 0 }],
    ["non-zero approvalResumeFailures", { approvalResumeFailures: 1 }],
  ]) {
    const r = validateBetaSoakEvidence(baseSoak(override), { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) });
    assert.equal(r.valid, false, `${label} must fail continuity policy`);
    assert.equal(r.continuityPolicyValid, false, `${label} must mark continuityPolicyValid=false`);
  }
}

// 10. K-REV-057: mandatory intermediate identity observations, sampling coverage,
// and internally consistent iteration accounting
{
  const missingObsGen = baseSoak({ observedGenerationIds: undefined });
  assert.equal(
    validateBetaSoakEvidence(missingObsGen, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) }).valid,
    false,
    "missing observedGenerationIds must fail",
  );
  const emptyObsInst = baseSoak({ observedInstanceIds: [] });
  assert.equal(
    validateBetaSoakEvidence(emptyObsInst, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) }).valid,
    false,
    "empty observedInstanceIds must fail",
  );
  const lowSamples = baseSoak({ observationSamples: 1 });
  assert.equal(
    validateBetaSoakEvidence(lowSamples, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) }).valid,
    false,
    "insufficient observationSamples (<2) must fail",
  );
  const badAccounting = baseSoak({ iterations: 3700, successes: 3699, failures: 0 });
  assert.equal(
    validateBetaSoakEvidence(badAccounting, { candidateBuildId: "build-aaa", sourceSha: "b".repeat(40) }).valid,
    false,
    "successes + failures !== iterations must fail",
  );
}

console.log("beta-soak-contract.test.mjs: all assertions passed");
