// P1: the structured audit-report contract. Findings are validated against the
// audit's required areas, every finding carries a disposition, and a FIXED
// claim requires independent verification evidence.
import assert from "node:assert/strict";
import { auditFindingSchema, directAuditFindingSha256, directAuditFindingDescription, directAuditOriginSchema, bindDirectAuditOrigin, validateAuditReport } from "./audit-report.js";

const base = {
  id: "F-1",
  area: "src/auth/",
  severity: "P1" as const,
  file: "src/auth/index.ts",
  observedBehavior: "approval check is skipped for the reconnect path",
  violatedInvariant: "an approval-gated operation must stay gated after reconnect",
  evidenceReceiptIds: ["src/auth/wste_1"],
  requiredCorrection: "re-check the approval on every reconnect",
  regressionTests: ["test/approval-reconnect.test.ts"],
  disposition: "DEFERRED" as const,
};

{
  const ok = validateAuditReport({
    findings: [base],
    requiredAreas: ["src/auth/"],
    observedToolEvents: [{ tool: "read", path: "src/auth/wste_1", success: true }],
  });
  assert.equal(ok.ok, true, `a complete finding validates: ${ok.problems.join("; ")}`);
  assert.equal(ok.findings.length, 1);
}

{
  const empty = validateAuditReport({ findings: [], requiredAreas: ["src/auth/"] });
  assert.equal(empty.ok, true, "an explicit empty finding list is a valid 'nothing found' report");
}

{
  const missing = validateAuditReport({ findings: undefined as unknown as unknown[], requiredAreas: ["src/auth/"] });
  assert.equal(missing.ok, false, "an omitted findings array is refused");
}

{
  const noDisposition = validateAuditReport({
    findings: [{ ...base, disposition: undefined }],
    requiredAreas: ["src/auth/"],
  });
  assert.equal(noDisposition.ok, false, "a finding without a disposition is refused");
  assert.match(noDisposition.problems.join(" "), /disposition/);
}

{
  const fixedWithoutVerification = validateAuditReport({
    findings: [{ ...base, disposition: "FIXED" }],
    requiredAreas: ["src/auth/"],
    observedToolEvents: [{ tool: "read", path: "src/auth/wste_1", success: true }],
  });
  assert.equal(fixedWithoutVerification.ok, false, "a FIXED claim without verification evidence is refused");
  assert.match(fixedWithoutVerification.problems.join(" "), /FIXED without independent verification/);
}

{
  const fixedWithVerification = validateAuditReport({
    findings: [{ ...base, disposition: "FIXED", verificationReceiptId: "src/auth/wste_verify_1" }],
    requiredAreas: ["src/auth/"],
    observedToolEvents: [{ tool: "read", path: "src/auth/wste_1", success: true }, { tool: "read", path: "src/auth/wste_verify_1", success: true }],
  });
  assert.equal(fixedWithVerification.ok, false, "two file reads are not independent verification");
  const receipt = {
    id: "verification-receipt", findingId: base.id, snapshotRef: "snapshot-a", check: base.regressionTests[0]!,
    findingSha256: directAuditFindingSha256(auditFindingSchema.parse(base)),
    status: "passed", source: "server_test_runner", verifierPrincipal: "independent-verifier",
  } as const;
  const input = {
    findings: [{ ...base, disposition: "FIXED", verificationReceiptId: receipt.id }],
    requiredAreas: ["src/auth/"], snapshotRef: "snapshot-a", implementerPrincipal: "implementer",
    observedToolEvents: [{ tool: "read", path: "src/auth/wste_1", success: true, sourceRevision: "snapshot-a" }],
  };
  assert.equal(validateAuditReport({ ...input, verificationReceipts: [receipt] }).ok, true);
  // K-2: finding evidenceReceiptIds backed only by a stale or unstamped read must fail closed.
  assert.equal(
    validateAuditReport({
      ...input,
      observedToolEvents: [{ tool: "read", path: "src/auth/wste_1", success: true, sourceRevision: "snapshot-stale" }],
      verificationReceipts: [receipt],
    }).ok,
    false,
    "K-2: finding evidenceReceiptIds backed only by stale-revision read must be rejected",
  );
  assert.equal(
    validateAuditReport({
      ...input,
      observedToolEvents: [{ tool: "read", path: "src/auth/wste_1", success: true }],
      verificationReceipts: [receipt],
    }).ok,
    false,
    "K-3a: unstamped read must not substantiate finding evidenceReceiptIds under verified snapshotRef",
  );
  // K-7: directory inspected via ls without trailing slash ("src/auth") must satisfy finding citing "src/auth/".
  assert.equal(
    validateAuditReport({
      findings: [{ ...base, disposition: "DEFERRED", evidenceReceiptIds: ["src/auth/"] }],
      requiredAreas: ["src/auth/"],
      snapshotRef: "snapshot-a",
      observedToolEvents: [{ tool: "ls", path: "src/auth", success: true, sourceRevision: "snapshot-a" }],
    }).ok,
    true,
    "K-7: ls('src/auth') must satisfy finding evidenceReceiptIds citing 'src/auth/'",
  );
  assert.equal(validateAuditReport({
    ...input,
    findings: [{ ...input.findings[0], violatedInvariant: "an unrelated invariant" }],
    verificationReceipts: [receipt],
  }).ok, false, "a different semantic finding may not borrow the same ID/check receipt");
  for (const invalid of [
    { ...receipt, verifierPrincipal: "implementer" }, { ...receipt, snapshotRef: "stale" },
    { ...receipt, status: "failed" as const }, { ...receipt, check: "not-the-declared-test" },
    { ...receipt, findingId: "different-finding" },
  ]) assert.equal(validateAuditReport({ ...input, verificationReceipts: [invalid] }).ok, false);
}

{
  const wrongArea = validateAuditReport({
    findings: [base],
    requiredAreas: ["src/billing/"],
    observedToolEvents: [{ tool: "read", path: "src/auth/wste_1", success: true }],
  });
  assert.equal(wrongArea.ok, false, "a finding outside the required areas is refused");
  assert.match(wrongArea.problems.join(" "), /not a required area/);
}

{
  const blockedArea = validateAuditReport({
    findings: [{ ...base, area: "src/legacy/" }],
    requiredAreas: ["src/auth/"],
    blockedAreas: ["src/legacy/"],
    observedToolEvents: [{ tool: "read", path: "src/auth/wste_1", success: true }],
  });
  assert.equal(blockedArea.ok, true, "a finding in an explicitly blocked area is accepted");
}

{
  const duplicate = validateAuditReport({
    findings: [base, { ...base }],
    requiredAreas: ["src/auth/"],
    observedToolEvents: [{ tool: "read", path: "src/auth/wste_1", success: true }],
  });
  assert.equal(duplicate.ok, false, "duplicate finding ids are refused");
  assert.match(duplicate.problems.join(" "), /repeats the id/);
}

{
  const origin = directAuditOriginSchema.parse(base);
  const bound = bindDirectAuditOrigin({ id: base.id, description: "reviewer-readable explanation",
    requiredAction: base.requiredCorrection, requiredVerification: base.regressionTests, directAuditOrigin: origin });
  assert.equal(bound.description, directAuditFindingDescription(auditFindingSchema.parse(base)));
  assert.deepEqual(bound.requiredVerification, base.regressionTests);
  assert.throws(() => bindDirectAuditOrigin({ description: "x", requiredAction: "different fix", directAuditOrigin: origin }),
    /conflicts with the mission finding/);
  assert.throws(() => bindDirectAuditOrigin({ description: "x", requiredAction: base.requiredCorrection, directAuditOrigin: { ...origin, regressionTests: [] } }),
    /at least one declared regression check/);
}

console.log("audit-report.test.ts: all assertions passed");
