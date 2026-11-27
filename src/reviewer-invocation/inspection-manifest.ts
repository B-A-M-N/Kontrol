/**
 * Single Canonical Inspection Evidence Evaluator & Manifest Authority
 * (K-WAKE-R4-011, K-WAKE-R4-012, K-WAKE-R5-007, K-WAKE-R5-008).
 *
 * Used identically by BOTH preflight (`inspection-service.ts`) AND the atomic
 * feedback commit transaction (`invocation-settlement-tx.ts`) so there is ONE
 * authoritative definition of automated approval inspection completeness.
 */
import { createHash } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import { isCloudProtectedPath } from "../review-browser/webui-cloud-projection.js";
import { CLOUD_EGRESS_POLICY_VERSION } from "./claim-service.js";

export interface InspectionEvidenceRecord {
  id: string;
  inspectionKind: string;
  packetSha256?: string | null;
  externalPacketSha256?: string | null;
  cloudEgressPolicyVersion?: string | null;
  relativePath?: string | null;
  byteOffset?: number | null;
  byteLength?: number | null;
  totalBytes?: number | null;
  omitted: boolean;
  incomplete: boolean;
  reason?: string | null;
}

/** Merge byte ranges and verify full `[0, totalBytes)` coverage without gaps. */
export function isByteRangeFullyCovered(
  ranges: ReadonlyArray<{ offset: number; length: number }>,
  totalBytes: number,
): boolean {
  if (totalBytes <= 0) return true;
  if (ranges.length === 0) return false;
  const sorted = ranges
    .filter((r) => r.length > 0 && r.offset >= 0)
    .map((r) => ({ start: r.offset, end: r.offset + r.length }))
    .sort((a, b) => a.start - b.start);
  if (sorted.length === 0 || sorted[0]!.start > 0) return false;
  let coveredEnd = sorted[0]!.end;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.start > coveredEnd) return false;
    if (sorted[i]!.end > coveredEnd) coveredEnd = sorted[i]!.end;
  }
  return coveredEnd >= totalBytes;
}

export interface ChangedFileDescriptor {
  path: string;
  type?: string;
  status?: string;
}

/**
 * Derive the canonical sorted list of required post-snapshot file paths from
 * submission metadata (`changedFiles` / `changedFilePaths` + `uncoveredPaths`).
 * K-WAKE-R6-008: Deleted files (`type === "deleted"` or `status === "deleted"`)
 * are satisfied by the canonical packet's deletion diff rather than requiring
 * a nonexistent post-snapshot file read!
 */
export function deriveRequiredInspectionFiles(input: {
  changedFiles?: readonly ChangedFileDescriptor[];
  changedFilePaths?: readonly string[];
  uncoveredPaths?: readonly string[];
}): string[] {
  const deletedPaths = new Set(
    (input.changedFiles ?? [])
      .filter((f) => f.type === "deleted" || f.status === "deleted")
      .map((f) => f.path.trim())
      .filter(Boolean),
  );
  const fromDescriptors = (input.changedFiles ?? [])
    .filter((f) => f.type !== "deleted" && f.status !== "deleted")
    .map((f) => f.path);
  return [
    ...new Set([
      ...fromDescriptors,
      ...(input.changedFilePaths ?? []),
      ...(input.uncoveredPaths ?? []),
    ].map((p) => p.trim()).filter((p) => Boolean(p) && !deletedPaths.has(p))),
  ].sort();
}

export function loadClaimInspectionEvidence(
  db: DatabaseHandle,
  invocationId: string,
  claimGeneration: number,
  enrollmentGeneration?: number,
): InspectionEvidenceRecord[] {
  const rows = (enrollmentGeneration !== undefined
    ? db.sqlite.prepare(`
        select id,
               inspection_kind as inspectionKind,
               packet_sha256 as packetSha256,
               external_packet_sha256 as externalPacketSha256,
               cloud_egress_policy_version as cloudEgressPolicyVersion,
               relative_path as relativePath,
               byte_offset as byteOffset,
               byte_length as byteLength,
               total_bytes as totalBytes,
               omitted,
               incomplete,
               reason
          from reviewer_invocation_inspections
         where invocation_id = ?
           and claim_generation = ?
           and enrollment_generation = ?
      `).all(invocationId, claimGeneration, enrollmentGeneration)
    : db.sqlite.prepare(`
        select id,
               inspection_kind as inspectionKind,
               packet_sha256 as packetSha256,
               external_packet_sha256 as externalPacketSha256,
               cloud_egress_policy_version as cloudEgressPolicyVersion,
               relative_path as relativePath,
               byte_offset as byteOffset,
               byte_length as byteLength,
               total_bytes as totalBytes,
               omitted,
               incomplete,
               reason
          from reviewer_invocation_inspections
         where invocation_id = ?
           and claim_generation = ?
      `).all(invocationId, claimGeneration)) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    inspectionKind: String(r.inspectionKind),
    packetSha256: typeof r.packetSha256 === "string" ? r.packetSha256 : null,
    externalPacketSha256: typeof r.externalPacketSha256 === "string" ? r.externalPacketSha256 : null,
    cloudEgressPolicyVersion: typeof r.cloudEgressPolicyVersion === "string" ? r.cloudEgressPolicyVersion : null,
    relativePath: typeof r.relativePath === "string" ? r.relativePath : null,
    byteOffset: typeof r.byteOffset === "number" ? r.byteOffset : null,
    byteLength: typeof r.byteLength === "number" ? r.byteLength : null,
    totalBytes: typeof r.totalBytes === "number" ? r.totalBytes : null,
    omitted: Boolean(r.omitted),
    incomplete: Boolean(r.incomplete),
    reason: typeof r.reason === "string" ? r.reason : null,
  }));
}

export type CanonicalInspectionEvaluationResult =
  | {
      complete: true;
      manifestSha256: string;
      packetReceiptId: string;
      externalPacketSha256?: string;
      cloudEgressPolicyVersion: string;
      requiredSnapshotFiles: string[];
    }
  | {
      complete: false;
      reason: string;
    };

/**
 * Pure canonical inspection completeness evaluator shared by preflight and
 * transactional commit (K-WAKE-R5-007 & K-WAKE-R5-008).
 */
export function evaluateCanonicalInspectionEvidence(input: {
  receipts: readonly InspectionEvidenceRecord[];
  expectedPacketSha256?: string;
  expectedManifestSha256?: string;
  changedFilePaths?: readonly string[];
  uncoveredPaths?: readonly string[];
  requiredSnapshotFiles?: readonly string[];
  extraProtectedPaths?: readonly string[];
}): CanonicalInspectionEvaluationResult {
  const validPacketReceipt = input.receipts.find((r) =>
    r.inspectionKind === "packet"
    && !r.incomplete
    && !r.omitted
    && r.cloudEgressPolicyVersion === CLOUD_EGRESS_POLICY_VERSION
    && (!input.expectedPacketSha256 || r.packetSha256 === input.expectedPacketSha256),
  );
  if (!validPacketReceipt) {
    return {
      complete: false,
      reason: "Server has not observed a valid canonical review packet inspection under current egress policy; call get_review_packet before approving.",
    };
  }
  if (input.receipts.some((r) => r.omitted)) {
    return {
      complete: false,
      reason: "Automated approval denied: server-observed inspection omitted cloud-protected paths; human review required.",
    };
  }
  const hardIncomplete = input.receipts.find((r) =>
    r.incomplete && r.reason !== "paginated_partial_read",
  );
  if (hardIncomplete) {
    return {
      complete: false,
      reason: `Automated approval denied: required inspection was incomplete or failed (${hardIncomplete.reason ?? "incomplete"}); human review required.`,
    };
  }

  const partialByPath = new Map<string, { totalBytes: number; ranges: Array<{ offset: number; length: number }> }>();
  const completeReadPaths = new Set<string>();
  for (const r of input.receipts) {
    if (r.inspectionKind !== "snapshot_file" || !r.relativePath) continue;
    if (!r.incomplete && !r.omitted) {
      completeReadPaths.add(r.relativePath);
    }
    if (typeof r.totalBytes !== "number" || typeof r.byteOffset !== "number" || typeof r.byteLength !== "number") continue;
    const entry = partialByPath.get(r.relativePath) ?? { totalBytes: r.totalBytes, ranges: [] };
    entry.ranges.push({ offset: r.byteOffset, length: r.byteLength });
    partialByPath.set(r.relativePath, entry);
  }
  for (const [path, info] of partialByPath.entries()) {
    if (!isByteRangeFullyCovered(info.ranges, info.totalBytes)) {
      return {
        complete: false,
        reason: `Automated approval denied: paginated snapshot inspection of "${path}" is incomplete (not all byte ranges retrieved).`,
      };
    }
    completeReadPaths.add(path);
  }

  const allPaths = deriveRequiredInspectionFiles({
    changedFilePaths: input.changedFilePaths,
    uncoveredPaths: input.uncoveredPaths,
  });
  if (allPaths.some((p) => isCloudProtectedPath(p, input.extraProtectedPaths))) {
    return {
      complete: false,
      reason: "Automated approval denied: submission touches cloud-protected paths that cannot be exposed to external reviewers; human review required.",
    };
  }

  const requiredFiles = [...new Set((input.requiredSnapshotFiles ?? []).map((p) => p.trim()).filter(Boolean))].sort();
  for (const reqPath of requiredFiles) {
    if (isCloudProtectedPath(reqPath, input.extraProtectedPaths)) {
      return {
        complete: false,
        reason: `Automated approval denied: required evidence path "${reqPath}" is cloud-protected; human review required.`,
      };
    }
    if (!completeReadPaths.has(reqPath)) {
      return {
        complete: false,
        reason: `Automated approval denied: required snapshot file "${reqPath}" has not been inspected in this claim.`,
      };
    }
  }

  const manifestSha256 = createHash("sha256").update(JSON.stringify({
    policyVersion: CLOUD_EGRESS_POLICY_VERSION,
    packetSha256: validPacketReceipt.packetSha256 ?? "",
    requiredSnapshotFiles: requiredFiles,
  })).digest("hex");

  if (input.expectedManifestSha256 && input.expectedManifestSha256 !== manifestSha256) {
    return {
      complete: false,
      reason: "Automated approval denied: required inspection manifest hash changed before commit.",
    };
  }

  return {
    complete: true,
    manifestSha256,
    packetReceiptId: validPacketReceipt.id,
    externalPacketSha256: validPacketReceipt.externalPacketSha256 ?? undefined,
    cloudEgressPolicyVersion: CLOUD_EGRESS_POLICY_VERSION,
    requiredSnapshotFiles: requiredFiles,
  };
}
