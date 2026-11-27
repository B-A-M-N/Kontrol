/**
 * Single Canonical Inspection Evidence Evaluator & Manifest Authority
 * (K-WAKE-R4-011, K-WAKE-R4-012, K-WAKE-R5-007, K-WAKE-R5-008).
 *
 * Used identically by BOTH preflight (`inspection-service.ts`) AND the atomic
 * feedback commit transaction (`invocation-settlement-tx.ts`) so there is ONE
 * authoritative definition of automated approval inspection completeness.
 */
import { createHash } from "node:crypto";
import { z } from "zod/v4";
import type { DatabaseHandle } from "../db/client.js";
import {
  buildEffectiveCloudEgressPolicy,
  isCloudProtectedPath,
} from "../review-browser/webui-cloud-projection.js";
import {
  isEvidenceSourceAllowed,
  selectEffectiveEvidenceResult,
  type EvidenceRecord,
} from "../mission/evidence-authority.js";
import type { MissionEvidenceSource } from "../mission-ledger.js";
import { CLOUD_EGRESS_POLICY_VERSION } from "./claim-service.js";

export interface InspectionEvidenceRecord {
  id: string;
  inspectionKind: string;
  packetSha256?: string | null;
  externalPacketSha256?: string | null;
  cloudEgressPolicyVersion?: string | null;
  cloudEgressPolicySha256?: string | null;
  snapshotRef?: string | null;
  relativePath?: string | null;
  byteOffset?: number | null;
  byteLength?: number | null;
  totalBytes?: number | null;
  omitted: boolean;
  incomplete: boolean;
  reason?: string | null;
}

export type ReviewInspectionRequirement =
  | { kind: "snapshot_file"; relativePath: string }
  | { kind: "submission_diff"; diffSha256: string }
  | {
      kind: "verification_receipt";
      receiptId?: string;
      criterionId?: string;
      missionId?: string;
      requiredVerificationType?: string;
      submissionId?: string;
      snapshotRef?: string;
    };

export interface ReviewInspectionManifest {
  version: 1;
  submissionId: string;
  reviewEpoch: number;
  snapshotKind?: string;
  snapshotRef: string;
  diffSha256: string;
  packetSha256: string;
  egressPolicySha256: string;
  requirements: ReviewInspectionRequirement[];
}

const reviewInspectionRequirementSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("snapshot_file"), relativePath: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("submission_diff"), diffSha256: z.string() }).strict(),
  z.object({
    kind: z.literal("verification_receipt"),
    receiptId: z.string().min(1).optional(),
    criterionId: z.string().min(1).optional(),
    missionId: z.string().min(1).optional(),
    requiredVerificationType: z.string().min(1).optional(),
    submissionId: z.string().min(1).optional(),
    snapshotRef: z.string().optional(),
  }).strict().refine((v) => Boolean(v.receiptId || v.criterionId), {
    message: "verification_receipt requires receiptId or criterionId",
  }),
]);

const reviewInspectionManifestSchema = z.object({
  version: z.literal(1),
  submissionId: z.string().min(1),
  reviewEpoch: z.number().int().min(0),
  snapshotKind: z.string().min(1).optional(),
  snapshotRef: z.string(),
  diffSha256: z.string(),
  packetSha256: z.string(),
  egressPolicySha256: z.string().min(1),
  requirements: z.array(reviewInspectionRequirementSchema),
}).strict();

/**
 * K-WAKE-R8-009: Runtime schema validation for persisted inspection manifests
 * (replaces unchecked `JSON.parse(...) as ReviewInspectionManifest`).
 */
export function parseReviewInspectionManifest(
  rawJson: string,
): { ok: true; manifest: ReviewInspectionManifest } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, reason: "persisted inspection manifest is not valid JSON." };
  }
  const validated = reviewInspectionManifestSchema.safeParse(parsed);
  if (!validated.success) {
    return { ok: false, reason: "persisted inspection manifest failed runtime schema validation." };
  }
  return { ok: true, manifest: validated.data };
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
  previousPath?: string;
  type?: string;
  status?: string;
}

export function requiresSubmissionDiffInspection(changedFiles?: readonly ChangedFileDescriptor[]): boolean {
  return (changedFiles ?? []).some((f) =>
    f.type === "deleted"
    || f.status === "deleted"
    || f.type === "rename-pure"
    || f.type === "rename-changed"
    || Boolean(f.previousPath),
  );
}

/**
 * K-WAKE-R7-003 & R7-006: Build a typed, immutable inspection manifest at
 * canonical submission admission.
 */
export function buildReviewInspectionManifest(input: {
  submissionId: string;
  reviewEpoch: number;
  snapshotKind?: string;
  snapshotRef: string;
  diffSha256: string;
  packetSha256: string;
  changedFiles?: readonly ChangedFileDescriptor[];
  changedFilePaths?: readonly string[];
  uncoveredPaths?: readonly string[];
  extraProtectedPaths?: readonly string[];
  verificationReceiptIds?: readonly string[];
  verificationCriteria?: ReadonlyArray<{
    criterionId: string;
    missionId?: string;
    requiredVerificationType?: string;
  }>;
}): { manifest: ReviewInspectionManifest; manifestSha256: string } {
  const egressPolicy = buildEffectiveCloudEgressPolicy(input.extraProtectedPaths, CLOUD_EGRESS_POLICY_VERSION);
  const requiredSnapshotFiles = deriveRequiredInspectionFiles({
    changedFiles: input.changedFiles,
    changedFilePaths: input.changedFilePaths,
    uncoveredPaths: input.uncoveredPaths,
  });
  const requirements: ReviewInspectionRequirement[] = requiredSnapshotFiles.map((relativePath) => ({
    kind: "snapshot_file" as const,
    relativePath,
  }));
  if (requiresSubmissionDiffInspection(input.changedFiles) && input.diffSha256) {
    requirements.push({ kind: "submission_diff", diffSha256: input.diffSha256 });
  }
  for (const receiptId of [...new Set(input.verificationReceiptIds ?? [])].sort()) {
    if (receiptId.trim()) requirements.push({ kind: "verification_receipt", receiptId: receiptId.trim() });
  }
  const sortedCriteria = [...(input.verificationCriteria ?? [])]
    .filter((c) => c.criterionId.trim().length > 0)
    .sort((a, b) => a.criterionId.localeCompare(b.criterionId));
  const seenCriteria = new Set<string>();
  for (const crit of sortedCriteria) {
    const cid = crit.criterionId.trim();
    if (seenCriteria.has(cid)) continue;
    seenCriteria.add(cid);
    requirements.push({
      kind: "verification_receipt",
      criterionId: cid,
      ...(crit.missionId?.trim() ? { missionId: crit.missionId.trim() } : {}),
      ...(crit.requiredVerificationType?.trim() ? { requiredVerificationType: crit.requiredVerificationType.trim() } : {}),
      submissionId: input.submissionId,
      snapshotRef: input.snapshotRef,
    });
  }
  const manifest: ReviewInspectionManifest = {
    version: 1,
    submissionId: input.submissionId,
    reviewEpoch: input.reviewEpoch,
    ...(input.snapshotKind?.trim() ? { snapshotKind: input.snapshotKind.trim() } : {}),
    snapshotRef: input.snapshotRef,
    diffSha256: input.diffSha256,
    packetSha256: input.packetSha256,
    egressPolicySha256: egressPolicy.policySha256,
    requirements,
  };
  const manifestSha256 = computeReviewInspectionManifestSha256(manifest);
  return { manifest, manifestSha256 };
}

export function computeReviewInspectionManifestSha256(manifest: ReviewInspectionManifest): string {
  return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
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
               cloud_egress_policy_sha256 as cloudEgressPolicySha256,
               snapshot_ref as snapshotRef,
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
               cloud_egress_policy_sha256 as cloudEgressPolicySha256,
               snapshot_ref as snapshotRef,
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
    cloudEgressPolicySha256: typeof r.cloudEgressPolicySha256 === "string" ? r.cloudEgressPolicySha256 : null,
    snapshotRef: typeof r.snapshotRef === "string" ? r.snapshotRef : null,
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
 * transactional commit (K-WAKE-R5-007, R5-008, R7-003, R7-006).
 */
export function evaluateCanonicalInspectionEvidence(input: {
  receipts: readonly InspectionEvidenceRecord[];
  manifest?: ReviewInspectionManifest;
  requiresImmutableInspectionManifest?: boolean;
  db?: DatabaseHandle;
  expectedPacketSha256?: string;
  expectedManifestSha256?: string;
  expectedSnapshotRef?: string;
  expectedDiffSha256?: string;
  requiresSubmissionDiff?: boolean;
  changedFilePaths?: readonly string[];
  uncoveredPaths?: readonly string[];
  requiredSnapshotFiles?: readonly string[];
  extraProtectedPaths?: readonly string[];
}): CanonicalInspectionEvaluationResult {
  // K-WAKE-R8-009: Newly admitted invocations MUST NOT silently fall back to
  // legacy dynamic inspection semantics when the immutable manifest is missing!
  if (input.requiresImmutableInspectionManifest && (!input.manifest || !input.expectedManifestSha256)) {
    return {
      complete: false,
      reason: "Automated approval denied (canonical_inspection_manifest_missing): invocation requires an immutable inspection manifest.",
    };
  }

  const currentPolicy = buildEffectiveCloudEgressPolicy(input.extraProtectedPaths, CLOUD_EGRESS_POLICY_VERSION);
  const expectedPacketSha256 = input.manifest?.packetSha256 ?? input.expectedPacketSha256;
  const expectedSnapshotRef = input.manifest?.snapshotRef ?? input.expectedSnapshotRef;
  const expectedDiffSha256 = input.manifest?.diffSha256 ?? input.expectedDiffSha256;

  if (input.manifest) {
    const computedManifestSha = computeReviewInspectionManifestSha256(input.manifest);
    if (input.expectedManifestSha256 && input.expectedManifestSha256 !== computedManifestSha) {
      return {
        complete: false,
        reason: "Automated approval denied: persisted inspection manifest hash mismatch.",
      };
    }
    if (input.manifest.egressPolicySha256 !== currentPolicy.policySha256) {
      return {
        complete: false,
        reason: "Automated approval denied (egress_policy_drift): effective cloud egress policy changed after submission admission.",
      };
    }
  }

  // K-WAKE-R8-008: Verify every approval-eligible inspection receipt matches
  // the exact effective egress policy fingerprint!
  const receiptMatchesPolicy = (r: InspectionEvidenceRecord): boolean => {
    if (r.cloudEgressPolicyVersion !== CLOUD_EGRESS_POLICY_VERSION) return false;
    if (r.cloudEgressPolicySha256) {
      return r.cloudEgressPolicySha256 === currentPolicy.policySha256;
    }
    // Pre-migration legacy receipts without a persisted policy SHA are rejected
    // for manifest-backed invocations.
    return !input.requiresImmutableInspectionManifest && !input.manifest;
  };

  const validPacketReceipt = input.receipts.find((r) =>
    r.inspectionKind === "packet"
    && !r.incomplete
    && !r.omitted
    && receiptMatchesPolicy(r)
    && (!expectedPacketSha256 || r.packetSha256 === expectedPacketSha256),
  );
  if (!validPacketReceipt) {
    return {
      complete: false,
      reason: "Server has not observed a valid canonical review packet inspection under current effective egress policy; call get_review_packet before approving.",
    };
  }
  if (input.receipts.some((r) => r.omitted)) {
    return {
      complete: false,
      reason: "Automated approval denied: server-observed inspection omitted or redacted cloud-protected content; human review required.",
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

  // K-WAKE-R9-007: Group snapshot page coverage by full representation identity
  // (snapshotRef, relativePath, canonicalContentSha256, externalContentSha256,
  // canonicalTotalBytes, egressPolicySha256) and reject conflicting hashes,
  // inconsistent lengths, or invalid ranges!
  interface SnapshotEvidenceGroup {
    snapshotRef: string;
    relativePath: string;
    canonicalContentSha256: string;
    externalContentSha256: string;
    canonicalTotalBytes: number;
    egressPolicySha256: string;
    ranges: Array<{ offset: number; length: number }>;
  }
  const strictManifestMode = Boolean(input.manifest || input.requiresImmutableInspectionManifest);
  const snapshotGroupsByPath = new Map<string, SnapshotEvidenceGroup>();
  const completeReadPaths = new Set<string>();
  for (const r of input.receipts) {
    if (r.inspectionKind !== "snapshot_file" || !r.relativePath) continue;
    // K-WAKE-R7-006: Stale snapshot inspection receipts MUST NOT satisfy current snapshot requirements!
    if (expectedSnapshotRef && r.snapshotRef !== expectedSnapshotRef) continue;
    // K-WAKE-R8-008: Snapshot receipts under a stale egress policy MUST NOT satisfy current requirements!
    if (!receiptMatchesPolicy(r)) continue;
    if (
      typeof r.totalBytes !== "number"
      || typeof r.byteOffset !== "number"
      || typeof r.byteLength !== "number"
    ) {
      if (!r.incomplete && !r.omitted && !strictManifestMode) {
        completeReadPaths.add(r.relativePath);
      }
      continue;
    }
    if (
      r.totalBytes < 0
      || r.byteOffset < 0
      || r.byteLength < 0
      || r.byteOffset + r.byteLength > r.totalBytes
    ) {
      return {
        complete: false,
        reason: `Automated approval denied: snapshot inspection receipt for "${r.relativePath}" has out-of-bounds byte range (${r.byteOffset}+${r.byteLength} > ${r.totalBytes}).`,
      };
    }
    const canonicalSha = r.packetSha256 ?? "";
    const externalSha = r.externalPacketSha256 ?? canonicalSha;
    const policySha = r.cloudEgressPolicySha256 ?? currentPolicy.policySha256;
    if (strictManifestMode && !r.omitted && canonicalSha && externalSha && canonicalSha !== externalSha) {
      return {
        complete: false,
        reason: `Automated approval denied: non-redacted snapshot inspection for "${r.relativePath}" has mismatched canonical and external content hashes.`,
      };
    }
    const existing = snapshotGroupsByPath.get(r.relativePath);
    if (existing) {
      if (
        existing.canonicalTotalBytes !== r.totalBytes
        || (existing.canonicalContentSha256 && canonicalSha && existing.canonicalContentSha256 !== canonicalSha)
        || (existing.externalContentSha256 && externalSha && existing.externalContentSha256 !== externalSha)
        || existing.egressPolicySha256 !== policySha
      ) {
        return {
          complete: false,
          reason: `Automated approval denied: conflicting snapshot representation identities observed across pages for "${r.relativePath}".`,
        };
      }
      existing.ranges.push({ offset: r.byteOffset, length: r.byteLength });
    } else {
      snapshotGroupsByPath.set(r.relativePath, {
        snapshotRef: r.snapshotRef ?? expectedSnapshotRef ?? "",
        relativePath: r.relativePath,
        canonicalContentSha256: canonicalSha,
        externalContentSha256: externalSha,
        canonicalTotalBytes: r.totalBytes,
        egressPolicySha256: policySha,
        ranges: [{ offset: r.byteOffset, length: r.byteLength }],
      });
    }
    if (!r.incomplete && !r.omitted) {
      completeReadPaths.add(r.relativePath);
    }
  }
  for (const [path, info] of snapshotGroupsByPath.entries()) {
    if (!isByteRangeFullyCovered(info.ranges, info.canonicalTotalBytes)) {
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

  const validateSnapshotRequirement = (reqPath: string): { ok: true } | { ok: false; reason: string } => {
    if (isCloudProtectedPath(reqPath, input.extraProtectedPaths)) {
      return {
        ok: false,
        reason: `Automated approval denied: required evidence path "${reqPath}" is cloud-protected; human review required.`,
      };
    }
    if (!completeReadPaths.has(reqPath)) {
      return {
        ok: false,
        reason: `Automated approval denied: required snapshot file "${reqPath}" has not been inspected for the current snapshot in this claim.`,
      };
    }
    return { ok: true };
  };

  const validateDiffRequirement = (diffSha256: string): { ok: true } | { ok: false; reason: string } => {
    const validDiffReceipt = input.receipts.find((r) => {
      if (
        r.inspectionKind !== "submission_diff"
        || r.incomplete
        || r.omitted
        || !receiptMatchesPolicy(r)
        || (diffSha256 && r.packetSha256 !== diffSha256)
      ) {
        return false;
      }
      // K-WAKE-R9-010: Strict manifest-backed invocations MUST require exact
      // snapshotRef match on submission_diff receipts (missing snapshotRef is rejected)!
      if (strictManifestMode && expectedSnapshotRef) {
        return r.snapshotRef === expectedSnapshotRef;
      }
      return !expectedSnapshotRef || !r.snapshotRef || r.snapshotRef === expectedSnapshotRef;
    });
    if (!validDiffReceipt) {
      return {
        ok: false,
        reason: "Automated approval denied: submission includes deleted or renamed files and requires inspecting the full authorized diff bound to the exact snapshot via get_review_submission before approving.",
      };
    }
    return { ok: true };
  };

  const parseEvidenceDetails = (raw?: string | null): unknown => {
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  };

  const resolveCanonicalSnapshotKind = (
    submissionId: string,
    manifest: ReviewInspectionManifest,
    snapshotRef?: string | null,
  ): string => {
    if (manifest.snapshotKind?.trim()) return manifest.snapshotKind.trim();
    if (input.db && submissionId) {
      try {
        const subRow = input.db.sqlite.prepare(
          "select snapshot_kind as snapshotKind from work_session_submissions where id = ? limit 1",
        ).get(submissionId) as { snapshotKind?: string | null } | undefined;
        if (subRow?.snapshotKind?.trim()) return subRow.snapshotKind.trim();
      } catch {
        // unit fixture without work_session_submissions row
      }
    }
    if (snapshotRef?.startsWith("fs:")) return "filesystem";
    return "git";
  };

  const inferSnapshotKind = (snapshotRef?: string | null, explicitKind?: string | null): string => {
    if (explicitKind?.trim()) return explicitKind.trim();
    if (snapshotRef?.startsWith("fs:")) return "filesystem";
    return "git";
  };

  const validateVerificationReceiptRequirement = (
    requirement: Extract<ReviewInspectionRequirement, { kind: "verification_receipt" }>,
    manifest: ReviewInspectionManifest,
  ): { ok: true } | { ok: false; reason: string } => {
    const label = requirement.receiptId ?? requirement.criterionId ?? "unknown";
    if (!input.db) {
      return {
        ok: false,
        reason: `Automated approval denied (verification_receipt_authority_unavailable): cannot verify required verification requirement "${label}" without authoritative mission evidence store.`,
      };
    }
    if (requirement.receiptId) {
      const row = input.db.sqlite.prepare(`
        select id,
               criterion_id as criterionId,
               submission_id as submissionId,
               review_epoch as reviewEpoch,
               snapshot_kind as snapshotKind,
               snapshot_ref as snapshotRef,
               snapshot_commit as snapshotCommit,
               status,
               attempt,
               created_at as createdAt,
               details_json as detailsJson
          from mission_evidence
         where id = ?
         limit 1
      `).get(requirement.receiptId) as {
        id?: string;
        criterionId?: string | null;
        submissionId?: string | null;
        reviewEpoch?: number | null;
        snapshotKind?: string | null;
        snapshotRef?: string | null;
        snapshotCommit?: string | null;
        status?: string;
        attempt?: number | null;
        createdAt?: string | null;
        detailsJson?: string | null;
      } | undefined;
      if (!row?.id) {
        return {
          ok: false,
          reason: `Automated approval denied (verification_receipt_missing): required verification receipt "${requirement.receiptId}" does not exist.`,
        };
      }
      if (row.status !== "passed") {
        return {
          ok: false,
          reason: `Automated approval denied (verification_receipt_not_passed): verification receipt "${requirement.receiptId}" has status "${row.status ?? "unknown"}".`,
        };
      }
      if (row.submissionId !== manifest.submissionId) {
        return {
          ok: false,
          reason: `Automated approval denied (verification_receipt_submission_mismatch): verification receipt "${requirement.receiptId}" belongs to submission "${row.submissionId ?? "(none)"}", expected "${manifest.submissionId}".`,
        };
      }
      const rowSnap = row.snapshotRef ?? row.snapshotCommit ?? "";
      if (manifest.snapshotRef && rowSnap !== manifest.snapshotRef) {
        return {
          ok: false,
          reason: `Automated approval denied (verification_receipt_snapshot_mismatch): verification receipt "${requirement.receiptId}" snapshot "${rowSnap}" does not match "${manifest.snapshotRef}".`,
        };
      }
      // K-WAKE-R11-010: Enforce canonical snapshotKind on explicit receiptId path too!
      const expectedReceiptSnapshotKind = resolveCanonicalSnapshotKind(manifest.submissionId, manifest, manifest.snapshotRef);
      const rowSnapshotKind = inferSnapshotKind(rowSnap, row.snapshotKind);
      if (row.snapshotKind?.trim() && rowSnapshotKind !== expectedReceiptSnapshotKind) {
        return {
          ok: false,
          reason: `Automated approval denied (verification_receipt_snapshot_kind_mismatch): verification receipt "${requirement.receiptId}" snapshotKind "${rowSnapshotKind}" does not match "${expectedReceiptSnapshotKind}".`,
        };
      }
      // K-WAKE-R9-009: Fail closed on null/missing reviewEpoch for strict manifests!
      if (row.reviewEpoch === null || row.reviewEpoch === undefined || row.reviewEpoch !== manifest.reviewEpoch) {
        return {
          ok: false,
          reason: `Automated approval denied (verification_receipt_epoch_mismatch): verification receipt "${requirement.receiptId}" reviewEpoch ${String(row.reviewEpoch)} does not match ${manifest.reviewEpoch}.`,
        };
      }
      // K-WAKE-R10-008: Enforce authoritative evidence source when verificationType is declared!
      if (requirement.requiredVerificationType) {
        const details = parseEvidenceDetails(row.detailsJson);
        const source = (typeof details === "object" && details ? (details as Record<string, unknown>).source : undefined) as MissionEvidenceSource | undefined;
        if (!source || !isEvidenceSourceAllowed(requirement.requiredVerificationType, source)) {
          return {
            ok: false,
            reason: `Automated approval denied (verification_receipt_unauthorized_source): verification receipt "${requirement.receiptId}" source "${String(source ?? "(missing)")}" is not allowed for verificationType "${requirement.requiredVerificationType}".`,
          };
        }
      }
      return { ok: true };
    }

    // K-WAKE-R9-009 & R10-008: Criterion-bound verification requirement evaluated
    // strictly through `src/mission/evidence-authority.ts` (`selectEffectiveEvidenceResult`
    // + `isEvidenceSourceAllowed`) so later failed/inconclusive attempts supersede
    // earlier passes and unauthorized evidence sources are always rejected!
    const critId = requirement.criterionId!;
    const reqSubmissionId = requirement.submissionId ?? manifest.submissionId;
    const reqSnapshotRef = requirement.snapshotRef ?? manifest.snapshotRef;
    const expectedSnapshotKind = resolveCanonicalSnapshotKind(reqSubmissionId, manifest, reqSnapshotRef);
    const verificationType = requirement.requiredVerificationType ?? "test";

    const rows = input.db.sqlite.prepare(`
      select id,
             mission_id as missionId,
             criterion_id as criterionId,
             submission_id as submissionId,
             review_epoch as reviewEpoch,
             snapshot_kind as snapshotKind,
             snapshot_ref as snapshotRef,
             snapshot_commit as snapshotCommit,
             status,
             attempt,
             created_at as createdAt,
             details_json as detailsJson
        from mission_evidence
       where criterion_id = ?
         and submission_id = ?
    `).all(critId, reqSubmissionId) as Array<{
      id: string;
      missionId?: string;
      criterionId?: string | null;
      submissionId?: string | null;
      reviewEpoch?: number | null;
      snapshotKind?: string | null;
      snapshotRef?: string | null;
      snapshotCommit?: string | null;
      status: string;
      attempt?: number | null;
      createdAt?: string | null;
      detailsJson?: string | null;
    }>;

    const evidenceRecords: EvidenceRecord[] = rows
      .filter((row) => !requirement.missionId || row.missionId === requirement.missionId)
      .map((row) => {
        const rowSnap = row.snapshotRef ?? row.snapshotCommit ?? "";
        return {
          id: row.id,
          status: row.status,
          submissionId: row.submissionId ?? undefined,
          reviewEpoch: row.reviewEpoch ?? undefined,
          snapshotKind: inferSnapshotKind(rowSnap, row.snapshotKind),
          snapshotRef: rowSnap,
          criterionId: row.criterionId ?? undefined,
          attempt: typeof row.attempt === "number" ? row.attempt : undefined,
          createdAt: row.createdAt ?? undefined,
          details: parseEvidenceDetails(row.detailsJson),
        };
      });

    const effective = selectEffectiveEvidenceResult(
      evidenceRecords,
      { criterionId: critId },
      {
        submissionId: reqSubmissionId,
        snapshotKind: expectedSnapshotKind,
        snapshotRef: reqSnapshotRef,
        reviewEpoch: manifest.reviewEpoch,
      },
      (source) => isEvidenceSourceAllowed(verificationType, source),
    );

    if (!effective) {
      return {
        ok: false,
        reason: `Automated approval denied (verification_criterion_unverified): required mission criterion "${critId}" has no qualifying verification evidence for verificationType "${verificationType}" bound to submission "${reqSubmissionId}", snapshot "${reqSnapshotRef}", and reviewEpoch ${manifest.reviewEpoch}.`,
      };
    }
    if (effective.status !== "passed") {
      return {
        ok: false,
        reason: `Automated approval denied (verification_criterion_not_passed): latest qualifying verification evidence "${effective.id}" for mission criterion "${critId}" has status "${effective.status}" (passing result required).`,
      };
    }
    return { ok: true };
  };

  const requiredFiles: string[] = [];
  let requiresSubmissionDiff = false;

  if (input.manifest) {
    // K-WAKE-R8-006: Exhaustive discriminated-union manifest evaluator.
    // Every declared requirement kind MUST be enforced; unknown kinds fail closed!
    for (const requirement of input.manifest.requirements) {
      switch (requirement.kind) {
        case "snapshot_file": {
          const path = requirement.relativePath.trim();
          if (path) {
            requiredFiles.push(path);
            const check = validateSnapshotRequirement(path);
            if (!check.ok) return { complete: false, reason: check.reason };
          }
          break;
        }
        case "submission_diff": {
          requiresSubmissionDiff = true;
          const check = validateDiffRequirement(requirement.diffSha256);
          if (!check.ok) return { complete: false, reason: check.reason };
          break;
        }
        case "verification_receipt": {
          const check = validateVerificationReceiptRequirement(requirement, input.manifest);
          if (!check.ok) return { complete: false, reason: check.reason };
          break;
        }
        default: {
          const exhaustiveCheck: never = requirement;
          return {
            complete: false,
            reason: `Automated approval denied: unsupported inspection manifest requirement kind "${String((exhaustiveCheck as { kind?: unknown })?.kind)}".`,
          };
        }
      }
    }
  } else {
    const legacyRequired = [
      ...new Set((input.requiredSnapshotFiles ?? []).map((p) => p.trim()).filter(Boolean)),
    ].sort();
    for (const reqPath of legacyRequired) {
      requiredFiles.push(reqPath);
      const check = validateSnapshotRequirement(reqPath);
      if (!check.ok) return { complete: false, reason: check.reason };
    }
    if (input.requiresSubmissionDiff) {
      requiresSubmissionDiff = true;
      const check = validateDiffRequirement(expectedDiffSha256 ?? "");
      if (!check.ok) return { complete: false, reason: check.reason };
    }
  }

  const sortedRequiredFiles = [...new Set(requiredFiles)].sort();
  const manifestSha256 = input.manifest
    ? computeReviewInspectionManifestSha256(input.manifest)
    : createHash("sha256").update(JSON.stringify({
        policyVersion: CLOUD_EGRESS_POLICY_VERSION,
        packetSha256: validPacketReceipt.packetSha256 ?? "",
        requiredSnapshotFiles: sortedRequiredFiles,
        requiresSubmissionDiff,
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
    requiredSnapshotFiles: sortedRequiredFiles,
  };
}
