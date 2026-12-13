import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isLegacyWebUiQualificationKind,
  LEGACY_OPTIONAL_WEBUI_KINDS,
  NATIVE_ORCHESTRATION_REQUIRED_KINDS,
  resolveContractRequiredQualificationKinds,
} from "../operational-capability-contract.mjs";
import { openDatabase } from "../db/client.js";
import { computeRuntimeConfigFingerprint } from "./live-projection.js";
import { RuntimeQualificationReceiptStore } from "./runtime-receipts.js";
import { requiresReviewerApproval } from "../work-sessions/types.js";

// 1. Canonical native_orchestration profile requires all native MCP/ACP capabilities and ZERO WebUI kinds.
const nativeKinds = resolveContractRequiredQualificationKinds({
  deploymentProfile: "native_orchestration",
});
for (const kind of NATIVE_ORCHESTRATION_REQUIRED_KINDS) {
  assert.equal(nativeKinds.includes(kind), true, `native_orchestration must require ${kind}`);
}
for (const legacyKind of LEGACY_OPTIONAL_WEBUI_KINDS) {
  assert.equal(nativeKinds.includes(legacyKind), false, `native_orchestration must NOT require legacy WebUI kind ${legacyKind}`);
  assert.equal(isLegacyWebUiQualificationKind(legacyKind), true);
}
assert.equal(isLegacyWebUiQualificationKind("persistent_review_loop"), false);

// 2. Native deployment runtimeConfigFingerprint is invariant under ordinary model/provider edits
//    and under absent or changed legacy WebUI browser auth.
const baseInput = {
  buildId: "285f055a0b8249cb",
  contentSha256: "a".repeat(64),
  toolSurfaceVersion: "1.0.4",
  schemaVersion: 163,
  deploymentProfile: "native_orchestration",
  requiredKinds: nativeKinds,
};
const fpBase = computeRuntimeConfigFingerprint({
  ...baseInput,
  providerConfigFingerprint: "1".repeat(64),
  browserAuthRevision: "1",
  webuiProvider: "chatgpt",
});
const fpAfterModelChangeAndNoBrowser = computeRuntimeConfigFingerprint({
  ...baseInput,
  providerConfigFingerprint: "2".repeat(64),
  browserAuthRevision: undefined,
  webuiProvider: undefined,
});
assert.equal(
  fpBase,
  fpAfterModelChangeAndNoBrowser,
  "native deployment runtimeConfigFingerprint must not change on ordinary model/provider edits or absent WebUI browser auth",
);

// Artifact/tool-surface changes STILL change runtimeConfigFingerprint.
const fpDifferentBuild = computeRuntimeConfigFingerprint({
  ...baseInput,
  buildId: "9999999999999999",
});
assert.notEqual(fpBase, fpDifferentBuild, "buildId change must still change runtimeConfigFingerprint");

// 3. Transport-independent completion policy semantics preserve reviewer-approval authority.
assert.equal(requiresReviewerApproval("reviewer_approval_required"), true);
assert.equal(requiresReviewerApproval("webui_approval_required"), true);
assert.equal(requiresReviewerApproval("agent_completion"), false);
assert.equal(requiresReviewerApproval(undefined), false);

// 4. persistent_review_loop receipt accepts native_mcp_acp evidence without browser/WebUI fields.
const dir = mkdtempSync(join(tmpdir(), "kontrol-native-arch-"));
const db = openDatabase(dir);
try {
  const store = new RuntimeQualificationReceiptStore(db.db);
  const receipt = store.record({
    kind: "persistent_review_loop",
    buildId: "285f055a0b8249cb",
    serverVersion: "1.0.4",
    toolSurfaceVersion: "1.0.4",
    subjectFingerprint: "b".repeat(64),
    status: "passed",
    assuranceClass: "live_server_issued",
    evidence: {
      transport: "native_mcp_acp",
      conversationMode: "native_mcp_acp",
      workSessionId: "wsess_native_1",
      firstSubmissionId: "wssub_1",
      secondSubmissionId: "wssub_2",
      firstFeedbackId: "fb_1",
      secondFeedbackId: "fb_2",
      reviewVerdicts: ["changes_requested", "approve"],
      completedRounds: 2,
    },
  });
  assert.equal(receipt.kind, "persistent_review_loop");
  assert.equal(receipt.status, "passed");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log("native-mcp-acp-architecture.test.ts: all assertions passed");
