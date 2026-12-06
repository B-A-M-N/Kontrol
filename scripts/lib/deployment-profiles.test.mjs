#!/usr/bin/env node
// K-REV-041 regression tests: deployment-profile manifest resolution and
// environment/subject isolation.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDeploymentProfile } from "./deployment-profiles.mjs";
import { MINIMUM_DEPLOYMENT_UPTIME_MS, validateBetaDeploymentUptimeReceipt } from "../beta-soak-contract.mjs";

const env = { HOME: "/home/tester", XDG_DATA_HOME: "/home/tester/.local/share" };

// 1. Built-in manifest resolves production and qualification-isolated cleanly.
const prod = resolveDeploymentProfile("production", { env });
assert.equal(prod.environment, "production");
assert.equal(prod.serviceName, "kontrol-core.service");
assert.equal(prod.stateDirectory, "/home/tester/.local/share/kontrol");

const qual = resolveDeploymentProfile("qualification-isolated", { env });
assert.equal(qual.environment, "qualification");
assert.equal(qual.serviceName, "kontrol-qualification.service");
assert.equal(qual.stateDirectory, "/home/tester/.kontrol-qualification/state");

// 2. Arbitrary / unknown profile IDs are rejected.
assert.throws(() => resolveDeploymentProfile("arbitrary-unit.service", { env }), /Invalid deployment profile ID/);
assert.throws(() => resolveDeploymentProfile("nonexistent", { env }), /Unknown deployment profile/);

// 3. Aliasing kontrol-core.service under a non-production profile is rejected.
const tmp = mkdtempSync(join(tmpdir(), "kontrol-profiles-"));
try {
  const badManifest = join(tmp, "bad-profiles.json");
  writeFileSync(badManifest, JSON.stringify({
    schemaVersion: 1,
    kind: "kontrol-deployment-profiles",
    profiles: {
      "sneaky-qual": {
        profileId: "sneaky-qual",
        environment: "qualification",
        serviceName: "kontrol-core.service",
        stateDirectory: "${HOME}/.kontrol-sneaky",
        serviceDataDirectory: "${HOME}/.kontrol-sneaky",
        authorizedRunnerLabels: ["self-hosted"],
      },
    },
  }));
  assert.throws(
    () => resolveDeploymentProfile("sneaky-qual", { manifestPath: badManifest, env }),
    /may not alias production unit/,
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// 4. Qualification-environment uptime evidence cannot silently satisfy a
// production-environment claim.
const now = Date.now();
const startedAt = new Date(now - MINIMUM_DEPLOYMENT_UPTIME_MS - 10 * 60_000).toISOString();
const checkedAt = new Date(now - 60_000).toISOString();
const qualReceipt = {
  kind: "kontrol-deployment-uptime-qualification",
  schemaVersion: 2,
  status: "qualified",
  qualified: true,
  policy: { minimumUptimeMs: MINIMUM_DEPLOYMENT_UPTIME_MS },
  startedAt,
  checkedAt,
  uptimeMs: Date.parse(checkedAt) - Date.parse(startedAt),
  subject: {
    profileId: "qualification-isolated",
    environment: "qualification",
    serviceName: "kontrol-qualification.service",
    stateDirectory: "/home/tester/.kontrol-qualification/state",
  },
  deployment: {
    buildId: "build-aaa",
    contentSha256: "a".repeat(64),
    sourceSha: "b".repeat(40),
    generationId: "gen-1",
    instanceId: "srv-1",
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
  workflow: { repository: "B-A-M-N/Kontrol", runId: "99", runAttempt: "1" },
};
const envMismatch = validateBetaDeploymentUptimeReceipt(qualReceipt, {
  candidateBuildId: "build-aaa",
  expectedEnvironment: "production",
});
assert.equal(envMismatch.valid, false, "qualification evidence must not satisfy production environment");
assert.ok(envMismatch.reasons.some((r) => r.includes("environment mismatch")));

const envMatch = validateBetaDeploymentUptimeReceipt(qualReceipt, {
  candidateBuildId: "build-aaa",
  expectedEnvironment: "qualification",
});
assert.equal(envMatch.valid, true, `matching environment must pass: ${envMatch.reasons.join("; ")}`);

console.log("deployment-profiles.test.mjs: ALL CHECKS PASSED");
