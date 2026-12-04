// K-REV-030/037 negative tests: the deployment-uptime receipt validator must
// reject cross-generation, cross-instance, and cross-subject evidence pooling.
// Run: node scripts/lib/beta-soak-contract.test.mjs
import assert from "node:assert/strict";
import { MINIMUM_DEPLOYMENT_UPTIME_MS, validateBetaDeploymentUptimeReceipt } from "../beta-soak-contract.mjs";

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

console.log("beta-soak-contract.test.mjs: all assertions passed");
