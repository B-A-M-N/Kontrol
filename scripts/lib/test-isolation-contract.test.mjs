#!/usr/bin/env node
// K-REV-044 regression tests: consolidated test-runner environment allowlist
// and canonical-vs-diagnostic selection enforcement.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertCanonicalTestSelection, buildTestRunnerEnvironment } from "./tool-environment.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));

// 1. Broad KONTROL_TEST_* / KONTROL_UI_* ambient keys are scrubbed unless
// explicitly allowlisted in TEST_RUNNER_CONTROL_KEYS.
{
  const polluted = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    KONTROL_ARTIFACT_PATH: "/tmp/leaked-artifact",
    KONTROL_LAUNCHER: "systemd",
    KONTROL_TEST_SECRET_BYPASS: "1",
    KONTROL_UI_FAKE_FLAG: "1",
    KONTROL_BETA_RUN_ID: "run-123",
  };
  const clean = buildTestRunnerEnvironment(polluted, {
    controlKeys: ["KONTROL_BETA_RUN_ID"],
  });
  assert.equal(clean.KONTROL_BETA_RUN_ID, "run-123");
  assert.equal(clean.KONTROL_ARTIFACT_PATH, undefined);
  assert.equal(clean.KONTROL_LAUNCHER, undefined);
  assert.equal(clean.KONTROL_TEST_SECRET_BYPASS, undefined);
  assert.equal(clean.KONTROL_UI_FAKE_FLAG, undefined);
  assert.throws(
    () => buildTestRunnerEnvironment(polluted, { controlKeys: ["KONTROL_TEST_SECRET_BYPASS"] }),
    /non-allowlisted test runner control key/,
  );
  console.log("test-isolation-contract.test: explicit control-key allowlist — ok");
}

// 2. Canonical qualification mode refuses diagnostic filters and substituted manifests.
{
  const defaultManifest = join(root, "scripts", "test-suites.json");
  // Diagnostic mode allows KONTROL_TEST_ONLY_ID (marks canonical=false).
  const diag = assertCanonicalTestSelection({
    env: {},
    manifestPath: defaultManifest,
    defaultManifestPath: defaultManifest,
    onlyId: "some-entry",
  });
  assert.equal(diag.canonical, false);

  // Canonical mode refuses KONTROL_TEST_ONLY_ID.
  assert.throws(() => assertCanonicalTestSelection({
    env: { KONTROL_CANONICAL_QUALIFICATION: "1" },
    manifestPath: defaultManifest,
    defaultManifestPath: defaultManifest,
    onlyId: "some-entry",
  }), /REFUSED under canonical qualification/);

  // Canonical mode refuses substituted manifest.
  assert.throws(() => assertCanonicalTestSelection({
    env: { KONTROL_CANONICAL_QUALIFICATION: "1" },
    manifestPath: "/tmp/fake-manifest.json",
    defaultManifestPath: defaultManifest,
    onlyId: null,
  }), /REFUSED under canonical qualification/);

  // Real subprocess check against run-integration-tests.mjs.
  const refused = spawnSync(process.execPath, [join(root, "scripts", "run-integration-tests.mjs")], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      KONTROL_CANONICAL_QUALIFICATION: "1",
      KONTROL_TEST_ONLY_ID: "only-one",
    },
  });
  assert.notEqual(refused.status, 0, "run-integration-tests must refuse KONTROL_TEST_ONLY_ID under canonical mode");
  assert.match(refused.stderr, /REFUSED under canonical qualification/);
  console.log("test-isolation-contract.test: canonical qualification refuses diagnostic subset — ok");
}

console.log("test-isolation-contract.test.mjs: ALL CHECKS PASSED");
