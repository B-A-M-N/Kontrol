import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildNativeSurfaceSanitizationProbe,
  importQualificationReceipt,
  listQualificationReceipts,
} from "./qualification.js";
import { deriveAgentSubjectFingerprint } from "../qualification/runtime-qualification.js";

// P1 #1 regression: live native-surface sanitization probe MUST send actual ESC (0x1b),
// BEL (0x07), and CSI8 (0x9b) control bytes — never literal "\u001b" backslash text!
const probe = buildNativeSurfaceSanitizationProbe("sentinel-123");
assert.equal(probe.charCodeAt(0), 27, "first byte of sanitization probe must be ESC (27), not backslash (92)");
assert.ok(probe.includes("\x1b"), "probe must contain real ESC (0x1b)");
assert.ok(probe.includes("\x07"), "probe must contain real BEL (0x07)");
assert.ok(probe.includes("\u009b"), "probe must contain real 8-bit CSI (0x9b)");
assert.ok(!probe.includes("\\u001b"), "probe must not contain literal backslash-u text");

const dir = mkdtempSync(join(tmpdir(), "kqualification-cli-"));
const previous = { ...process.env };
process.env.KONTROL_CONFIG_DIR = join(dir, "config");
process.env.KONTROL_STATE_DIR = join(dir, "state");
process.env.KONTROL_ALLOWED_ROOTS = dir;
process.env.KONTROL_OAUTH_OWNER_TOKEN = "owner-token-test";
const file = join(dir, "receipt.json");
try {
  const fp = deriveAgentSubjectFingerprint("reviewed_task_real_agent", {
    buildId: "build-test",
    provider: "nvidia",
    model: "nvidia/nemotron-3-ultra-550b-a55b",
  });
  writeFileSync(file, JSON.stringify({
    kind: "reviewed_task_real_agent",
    buildId: "build-test",
    subjectFingerprint: fp,
    status: "passed",
    provider: "nvidia",
    model: "nvidia/nemotron-3-ultra-550b-a55b",
    evidence: {
      firstSubmissionId: "sub-1",
      secondSubmissionId: "sub-2",
      continuationObserved: true,
      reviewVerdicts: ["changes_requested", "approve"],
      executionIdentitySha256: "b".repeat(64),
      identitySource: "dispatch_attempt",
      executionIdentitySource: "peer_acceptance",
      fixtureVerification: { passed: true },
    },
  }));
  const imported = importQualificationReceipt(file, { strict: true });
  assert.equal(imported.kind, "reviewed_task_real_agent");
  assert.equal(imported.status, "passed");
  assert.ok(listQualificationReceipts().some((receipt) => receipt.id === imported.id));

  // Strict import must reject deficient evidence.
  writeFileSync(file, JSON.stringify({
    kind: "reviewed_task_real_agent",
    buildId: "build-test",
    subjectFingerprint: fp,
    status: "passed",
    provider: "nvidia",
    model: "nvidia/nemotron-3-ultra-550b-a55b",
    evidence: { continuationObserved: true },
  }));
  assert.throws(() => importQualificationReceipt(file, { strict: true }), /distinct submission IDs/);

  // Non-strict (--allow-legacy) succeeds historically as legacy_import.
  const legacy = importQualificationReceipt(file, { strict: false });
  assert.equal(legacy.status, "passed");

  writeFileSync(file, JSON.stringify({
    kind: "reviewed_task_real_agent",
    buildId: "build-test",
    subjectFingerprint: "subject-test",
    status: "passed",
    evidence: { api_key: "must-not-be-persisted" },
  }));
  assert.throws(() => importQualificationReceipt(file), /credential-shaped/);

  writeFileSync(file, JSON.stringify({ kind: "unknown", buildId: "b", subjectFingerprint: "s", status: "passed", evidence: {} }));
  assert.throws(() => importQualificationReceipt(file), /unknown qualification kind/);
} finally {
  process.env = previous;
  rmSync(dir, { recursive: true, force: true });
}
console.log("qualification.test.ts: all assertions passed");
