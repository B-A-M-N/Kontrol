// P1: the structured audit-report contract. Findings are validated against the
// audit's required areas, every finding carries a disposition, and a FIXED
// claim requires independent verification evidence.
import assert from "node:assert/strict";
import { validateAuditReport } from "./audit-report.js";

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
  assert.equal(fixedWithVerification.ok, true, "a FIXED claim with verification evidence validates");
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

console.log("audit-report.test.ts: all assertions passed");
