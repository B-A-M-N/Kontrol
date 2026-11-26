/**
 * Qualification Receipt Matcher & Field-Level Mismatch Diagnostics (K-148-001).
 *
 * Determines whether a stored receipt satisfies current `(buildId,
 * toolSurfaceVersion, expectedSubjectFingerprint, at)` AND produces structured
 * field-level diffs when a receipt is stale instead of opaque error text.
 */
import type { QualificationReceipt } from "./runtime-receipts.js";

export interface QualificationFieldMismatch {
  field: string;
  expected: string;
  actual: string;
}

export function diagnoseReceiptMismatch(input: {
  latestReceipt?: QualificationReceipt;
  expectedBuildId: string;
  expectedToolSurfaceVersion: string;
  expectedSubjectFingerprint: string;
  expectedSubjectMaterial?: Record<string, string>;
  at?: string;
}): {
  mismatchedFields: QualificationFieldMismatch[];
  summary: string;
} {
  const { latestReceipt, expectedBuildId, expectedToolSurfaceVersion, expectedSubjectFingerprint, expectedSubjectMaterial } = input;
  if (!latestReceipt) {
    return { mismatchedFields: [], summary: "no receipt of this kind" };
  }
  const mismatches: QualificationFieldMismatch[] = [];
  if (latestReceipt.status !== "passed") {
    mismatches.push({ field: "status", expected: "passed", actual: latestReceipt.status });
  }
  if (latestReceipt.buildId !== expectedBuildId) {
    mismatches.push({ field: "buildId", expected: expectedBuildId, actual: latestReceipt.buildId });
  }
  if (latestReceipt.toolSurfaceVersion !== expectedToolSurfaceVersion) {
    mismatches.push({
      field: "toolSurfaceVersion",
      expected: expectedToolSurfaceVersion,
      actual: latestReceipt.toolSurfaceVersion,
    });
  }
  const nowIso = input.at ?? new Date().toISOString();
  if (latestReceipt.expiresAt && latestReceipt.expiresAt <= nowIso) {
    mismatches.push({ field: "expiresAt", expected: `>${nowIso}`, actual: latestReceipt.expiresAt });
  }
  if (latestReceipt.subjectFingerprint !== expectedSubjectFingerprint) {
    mismatches.push({
      field: "subjectFingerprint",
      expected: expectedSubjectFingerprint.slice(0, 12),
      actual: latestReceipt.subjectFingerprint.slice(0, 12),
    });
    // Inspect persisted receipt fields / evidence for exact differing subject fields!
    let ev: Record<string, unknown> = {};
    try {
      ev = JSON.parse(latestReceipt.evidenceJson) as Record<string, unknown>;
    } catch {
      ev = {};
    }
    const actualFields: Record<string, string | undefined> = {
      agentId: latestReceipt.agentId,
      agentGeneration: latestReceipt.agentGeneration,
      provider: latestReceipt.provider,
      model: latestReceipt.model,
      providerConfigSha256: latestReceipt.providerConfigSha256,
      settlementMode: typeof ev.settlementMode === "string" ? ev.settlementMode : undefined,
      returnPathPrincipalId: typeof ev.returnPathPrincipalId === "string"
        ? ev.returnPathPrincipalId
        : typeof ev.authenticatedReturnPathPrincipal === "string"
          ? ev.authenticatedReturnPathPrincipal
          : undefined,
      connectorIdentity: typeof ev.connectorIdentity === "string" ? ev.connectorIdentity : undefined,
      conversationMode: typeof ev.conversationMode === "string" ? ev.conversationMode : undefined,
      browserProfileId: typeof ev.browserProfileId === "string" ? ev.browserProfileId : undefined,
      executionMode: typeof ev.executionMode === "string"
        ? ev.executionMode
        : ev.webuiSupervised === true
          ? "webui_supervised"
          : ev.webuiSupervised === false
            ? "direct_reviewer"
            : undefined,
    };
    if (expectedSubjectMaterial) {
      for (const [k, expectedVal] of Object.entries(expectedSubjectMaterial)) {
        if (k === "buildId" || k === "toolSurfaceVersion") continue;
        const actualVal = actualFields[k];
        if (actualVal !== undefined && actualVal !== expectedVal) {
          mismatches.push({ field: k, expected: expectedVal, actual: actualVal });
        }
      }
    }
  }

  const summary = mismatches.length > 0
    ? `stale receipt (${latestReceipt.id.slice(0, 8)}): mismatched ${mismatches.map((m) => `${m.field}[expected=${m.expected}, actual=${m.actual}]`).join(", ")}`
    : `no current non-expired passed receipt for build=${expectedBuildId} toolSurface=${expectedToolSurfaceVersion} subject=${expectedSubjectFingerprint.slice(0, 12)}`;

  return { mismatchedFields: mismatches, summary };
}
