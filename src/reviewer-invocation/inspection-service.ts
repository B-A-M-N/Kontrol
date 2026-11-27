/**
 * External Reviewer Inspection Service
 * (K-WAKE-R2-002, K-WAKE-R2-006, K-WAKE-R2-018, K-WAKE-R3-011, K-WAKE-R3-012, K-WAKE-R3-013, K-WAKE-R3-015).
 *
 * Guarantees:
 * - Single canonical external packet projection (`projectExternalReviewPacket`)
 *   persisting BOTH `canonicalPacketSha256` and `externalPacketSha256` + `cloudEgressPolicyVersion`.
 * - Real protocol-specific packets for consultations, supervisor decisions, and
 *   human approval notices (never metadata-only stubs; returns `packet_unavailable` if missing).
 * - Revalidates active claim AFTER async snapshot file retrieval and BEFORE returning content.
 * - Tracks normalized byte-range coverage for paginated large files and rejects
 *   automated approval when any required inspection failed, was omitted, or remains incomplete.
 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import { reviewerInvocationInspections } from "../db/schema.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import {
  buildEffectiveCloudEgressPolicy,
  createWebUiSafeSubmissionProjection,
  isCloudProtectedPath,
  projectCloudPacketWithMeta,
  redactCloudTextWithMeta,
  type CloudSubmissionProjection,
} from "../review-browser/webui-cloud-projection.js";
import type { ReviewCheckpointManager } from "../review-checkpoints.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import { authorizeReviewerInvocationOperation } from "./authority.js";
import { CLOUD_EGRESS_POLICY_VERSION, projectExternalReviewPacket } from "./claim-service.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import {
  evaluateCanonicalInspectionEvidence,
  isByteRangeFullyCovered,
  parseReviewInspectionManifest,
} from "./inspection-manifest.js";
import { createInvocationProtocolPacketReader, type InvocationProtocolPacketReader } from "./protocol-packet-reader.js";
export { isByteRangeFullyCovered };
import { createSupervisorModelDecisionStore } from "../supervisor-model/decision-store.js";
import type { InvocationInspectionReceipt } from "./types.js";

export interface ExtendedInspectionReceipt extends InvocationInspectionReceipt {
  externalPacketSha256?: string;
  cloudEgressPolicyVersion?: string;
  cloudEgressPolicySha256?: string;
  byteOffset?: number;
  byteLength?: number;
  totalBytes?: number;
}

/**
 * K-WAKE-R8-005: Slice a UTF-8 Buffer strictly in UTF-8 byte coordinates while
 * preserving valid UTF-8 codepoint boundaries (never emitting U+FFFD or losing
 * bytes across page boundaries, and always making forward progress).
 */
export function sliceUtf8BytesSafe(
  buf: Buffer,
  requestedOffsetBytes: number,
  requestedLimitBytes?: number,
): {
  offsetBytes: number;
  returnedBytes: number;
  nextOffsetBytes?: number;
  truncated: boolean;
  content: string;
} {
  const total = buf.byteLength;
  let start = Math.max(0, Math.min(Math.trunc(requestedOffsetBytes), total));
  // Align start backwards to the leading byte if a caller supplied a mid-codepoint offset.
  while (start > 0 && start < total && (buf[start]! & 0xc0) === 0x80) {
    start--;
  }
  if (start >= total) {
    return { offsetBytes: total, returnedBytes: 0, truncated: false, content: "" };
  }
  let end = requestedLimitBytes !== undefined
    ? Math.min(start + Math.max(1, Math.trunc(requestedLimitBytes)), total)
    : total;
  if (end < total) {
    // Back off end to a clean UTF-8 codepoint boundary.
    while (end > start && (buf[end]! & 0xc0) === 0x80) {
      end--;
    }
    // If limit was smaller than a single multibyte codepoint at `start`, include that full codepoint
    // so pagination always makes forward progress without splitting UTF-8.
    if (end === start) {
      end = start + 1;
      while (end < total && (buf[end]! & 0xc0) === 0x80) {
        end++;
      }
    }
  }
  return {
    offsetBytes: start,
    returnedBytes: end - start,
    ...(end < total ? { nextOffsetBytes: end } : {}),
    truncated: end < total,
    content: buf.subarray(start, end).toString("utf8"),
  };
}

export interface ReadInvocationSubmissionInput {
  principalRole?: string;
  authenticatedPrincipalId?: string;
  connectionContext?: ConnectionContext;
  requestedEnrollmentId?: string;
  invocationId: string;
  fencingToken: string;
  workSessionId: string;
  submissionId: string;
  reviewEpoch?: number;
  diffSha256?: string;
  now?: Date;
}

export interface InspectionServiceDeps {
  db: DatabaseHandle;
  reviewRoutes?: ReviewRouteStore;
  reviewCheckpoints?: ReviewCheckpointManager;
  workspaces?: WorkspaceRegistry;
  workSessions: {
    get(id: string): {
      id: string;
      workspaceSessionId: string;
      latestSubmission?: {
        id: string;
        reviewEpoch?: number;
        snapshotKind?: "git" | "filesystem";
        snapshotRef?: string;
        snapshotCommit?: string;
        diff?: string;
        diffSha256?: string;
        message?: string;
        files?: Array<{ path: string; previousPath?: string; type?: string; status?: string; additions?: number; removals?: number }>;
        coverage?: {
          status: "complete" | "incomplete" | "unknown";
          backend: "git" | "filesystem" | "unknown";
          uncoveredPaths: string[];
          reasons: string[];
          assessedAt: string;
          errorCode?: string;
        };
      };
    } | undefined;
    getSubmissions?(id: string): Array<{
      id: string;
      reviewEpoch?: number;
      snapshotKind?: "git" | "filesystem";
      snapshotRef?: string;
      snapshotCommit?: string;
      diff?: string;
      diffSha256?: string;
      message?: string;
      files?: Array<{ path: string; previousPath?: string; type?: string; status?: string; additions?: number; removals?: number }>;
      coverage?: {
        status: "complete" | "incomplete" | "unknown";
        backend: "git" | "filesystem" | "unknown";
        uncoveredPaths: string[];
        reasons: string[];
        assessedAt: string;
        errorCode?: string;
      };
    }>;
  };
  extraProtectedPaths?: readonly string[];
}

export function createInvocationInspectionService(deps: InspectionServiceDeps) {
  const invocations = new ReviewerInvocationStore(deps.db);

  function recordReceipt(
    receipt: Omit<ExtendedInspectionReceipt, "id" | "createdAt">,
  ): ExtendedInspectionReceipt {
    const id = `insp_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    deps.db.db.insert(reviewerInvocationInspections).values({
      id,
      invocationId: receipt.invocationId,
      claimGeneration: receipt.claimGeneration,
      enrollmentId: receipt.enrollmentId,
      enrollmentGeneration: receipt.enrollmentGeneration,
      inspectionKind: receipt.inspectionKind,
      packetRepresentation: receipt.packetRepresentation ?? null,
      packetSha256: receipt.packetSha256 ?? null,
      externalPacketSha256: receipt.externalPacketSha256 ?? null,
      cloudEgressPolicyVersion: receipt.cloudEgressPolicyVersion ?? null,
      cloudEgressPolicySha256: receipt.cloudEgressPolicySha256 ?? null,
      snapshotRef: receipt.snapshotRef ?? null,
      relativePath: receipt.relativePath ?? null,
      byteOffset: receipt.byteOffset ?? null,
      byteLength: receipt.byteLength ?? null,
      totalBytes: receipt.totalBytes ?? null,
      omitted: receipt.omitted ? 1 : 0,
      incomplete: receipt.incomplete ? 1 : 0,
      reason: receipt.reason ?? null,
      createdAt,
    }).run();
    return { id, ...receipt, createdAt };
  }

  function listReceiptsForClaim(invocationId: string, claimGeneration: number): ExtendedInspectionReceipt[] {
    const rows = deps.db.sqlite.prepare(`
      select id, invocation_id as invocationId, claim_generation as claimGeneration,
             enrollment_id as enrollmentId, enrollment_generation as enrollmentGeneration,
             inspection_kind as inspectionKind, packet_representation as packetRepresentation,
             packet_sha256 as packetSha256, external_packet_sha256 as externalPacketSha256,
             cloud_egress_policy_version as cloudEgressPolicyVersion,
             cloud_egress_policy_sha256 as cloudEgressPolicySha256,
             snapshot_ref as snapshotRef, relative_path as relativePath,
             byte_offset as byteOffset, byte_length as byteLength, total_bytes as totalBytes,
             omitted, incomplete, reason, created_at as createdAt
        from reviewer_invocation_inspections
       where invocation_id = ? and claim_generation = ?
       order by created_at asc
    `).all(invocationId, claimGeneration) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      invocationId: String(r.invocationId),
      claimGeneration: Number(r.claimGeneration),
      enrollmentId: String(r.enrollmentId),
      enrollmentGeneration: Number(r.enrollmentGeneration),
      inspectionKind: String(r.inspectionKind) as InvocationInspectionReceipt["inspectionKind"],
      ...(r.packetRepresentation ? { packetRepresentation: String(r.packetRepresentation) as "canonical_internal" | "cloud_redacted_external" } : {}),
      ...(r.packetSha256 ? { packetSha256: String(r.packetSha256) } : {}),
      ...(r.externalPacketSha256 ? { externalPacketSha256: String(r.externalPacketSha256) } : {}),
      ...(r.cloudEgressPolicyVersion ? { cloudEgressPolicyVersion: String(r.cloudEgressPolicyVersion) } : {}),
      ...(r.cloudEgressPolicySha256 ? { cloudEgressPolicySha256: String(r.cloudEgressPolicySha256) } : {}),
      ...(r.snapshotRef ? { snapshotRef: String(r.snapshotRef) } : {}),
      ...(r.relativePath ? { relativePath: String(r.relativePath) } : {}),
      ...(typeof r.byteOffset === "number" ? { byteOffset: r.byteOffset } : {}),
      ...(typeof r.byteLength === "number" ? { byteLength: r.byteLength } : {}),
      ...(typeof r.totalBytes === "number" ? { totalBytes: r.totalBytes } : {}),
      omitted: Boolean(r.omitted),
      incomplete: Boolean(r.incomplete),
      ...(r.reason ? { reason: String(r.reason) } : {}),
      createdAt: String(r.createdAt),
    }));
  }

  const protocolPacketReader: InvocationProtocolPacketReader = createInvocationProtocolPacketReader({
    db: deps.db,
  });

  return {
    listReceiptsForClaim,

    getPacket(input: {
      principalRole?: string;
      authenticatedPrincipalId?: string;
      connectionContext?: ConnectionContext;
      requestedEnrollmentId?: string;
      invocationId: string;
      fencingToken: string;
      now?: Date;
    }):
      | {
          ok: true;
          invocationId: string;
          state: string;
          packetRepresentation: "cloud_redacted_external";
          canonicalPacketSha256: string;
          externalPacketSha256: string;
          cloudEgressPolicyVersion: string;
          packet: Record<string, unknown>;
          inspectionReceiptId: string;
        }
      | { ok: false; code: string; message: string } {
      const now = input.now ?? new Date();
      const auth = authorizeReviewerInvocationOperation({
        db: deps.db,
        reviewRoutes: deps.reviewRoutes,
        workspaces: deps.workspaces,
        principalRole: input.principalRole,
        authenticatedPrincipalId: input.authenticatedPrincipalId,
        connectionContext: input.connectionContext,
        requestedEnrollmentId: input.requestedEnrollmentId,
        invocationId: input.invocationId,
        fencingToken: input.fencingToken,
        operation: "get_packet",
        now,
      });
      if (!auth.ok || !auth.invocation) {
        return { ok: false, code: !auth.ok ? auth.code : "unknown", message: !auth.ok ? auth.message : "Unauthorized." };
      }

      const updated = invocations.markInspecting(input.invocationId, input.fencingToken, now);
      if (!updated) {
        return { ok: false, code: "claim_invalid", message: "Claim is invalid, expired, or superseded." };
      }

      if (updated.resourceKind !== "review") {
        const built = protocolPacketReader.readForInvocation(updated);
        if (!built.ok) {
          recordReceipt({
            invocationId: updated.id,
            claimGeneration: updated.claimGeneration,
            enrollmentId: auth.enrollment.id,
            enrollmentGeneration: auth.enrollment.generation,
            inspectionKind: "packet",
            omitted: false,
            incomplete: true,
            reason: built.code,
          });
          return built;
        }
        // K-WAKE-R4-013 & K-WAKE-R5-001: Verify immutable canonical packet hash
        // against persisted invocation hash (accepting exact envelope hash or
        // legacy canonical resource hash).
        if (
          updated.packetSha256
          && updated.packetSha256 !== built.canonicalPacketSha256
          && updated.packetSha256 !== built.canonicalResourceSha256
        ) {
          recordReceipt({
            invocationId: updated.id,
            claimGeneration: updated.claimGeneration,
            enrollmentId: auth.enrollment.id,
            enrollmentGeneration: auth.enrollment.generation,
            inspectionKind: "packet",
            omitted: false,
            incomplete: true,
            reason: "packet_integrity_failed",
          });
          return {
            ok: false,
            code: "packet_integrity_failed",
            message: `Canonical ${updated.resourceKind} packet hash does not match invocation packetSha256.`,
          };
        }
        const canonicalSha = built.canonicalPacketSha256;
        // K-WAKE-R5-011, K-WAKE-R6-003, K-WAKE-R7-002 & K-WAKE-R7-004:
        // Use the single shared cloud packet projection with operator-configured
        // extraProtectedPaths and full redaction/omission metadata!
        const nonReviewProj = projectCloudPacketWithMeta(
          built.canonicalPacket,
          deps.extraProtectedPaths,
          CLOUD_EGRESS_POLICY_VERSION,
        );
        const redactionOccurred = !nonReviewProj.requiredEvidenceComplete;
        const receipt = recordReceipt({
          invocationId: updated.id,
          claimGeneration: updated.claimGeneration,
          enrollmentId: auth.enrollment.id,
          enrollmentGeneration: auth.enrollment.generation,
          inspectionKind: "packet",
          packetRepresentation: "cloud_redacted_external",
          packetSha256: canonicalSha,
          externalPacketSha256: nonReviewProj.externalPacketSha256,
          cloudEgressPolicyVersion: nonReviewProj.egressPolicy.version,
          cloudEgressPolicySha256: nonReviewProj.egressPolicy.policySha256,
          omitted: redactionOccurred,
          incomplete: redactionOccurred,
          ...(redactionOccurred
            ? { reason: nonReviewProj.inspectionLimitations.join(",") || "cloud_egress_redacted_content" }
            : {}),
        });
        // K-WAKE-R5-003 & K-WAKE-R6-003: Record approval-eligible canonical
        // supervisor input-delivery evidence ONLY when required semantic input
        // was delivered completely without disqualifying redaction/omission!
        if (updated.resourceKind === "supervisor_decision" && updated.resourceId && !redactionOccurred) {
          createSupervisorModelDecisionStore(deps.db).recordInputDelivery(updated.resourceId, {
            inputSha256: built.canonicalResourceSha256,
            attemptId: `invocation:${updated.id}:claim:${updated.claimGeneration}:enr:${auth.enrollment.generation}`,
          });
        }
        return {
          ok: true,
          invocationId: updated.id,
          state: updated.state,
          packetRepresentation: "cloud_redacted_external",
          canonicalPacketSha256: canonicalSha,
          externalPacketSha256: nonReviewProj.externalPacketSha256,
          cloudEgressPolicyVersion: nonReviewProj.egressPolicy.version,
          packet: nonReviewProj.packet,
          inspectionReceiptId: receipt.id,
        };
      }

      const projected = projectExternalReviewPacket(deps.reviewRoutes, updated.handoffId, deps.extraProtectedPaths);
      if (!projected.ok) {
        recordReceipt({
          invocationId: updated.id,
          claimGeneration: updated.claimGeneration,
          enrollmentId: auth.enrollment.id,
          enrollmentGeneration: auth.enrollment.generation,
          inspectionKind: "packet",
          omitted: false,
          incomplete: true,
          reason: projected.code,
        });
        return projected;
      }

      if (updated.packetSha256 && projected.canonicalPacketSha256 !== updated.packetSha256) {
        recordReceipt({
          invocationId: updated.id,
          claimGeneration: updated.claimGeneration,
          enrollmentId: auth.enrollment.id,
          enrollmentGeneration: auth.enrollment.generation,
          inspectionKind: "packet",
          omitted: false,
          incomplete: true,
          reason: "packet_integrity_failed",
        });
        return {
          ok: false,
          code: "packet_integrity_failed",
          message: `Persisted canonical review packet hash does not match invocation packetSha256 (${updated.packetSha256}).`,
        };
      }

      // K-WAKE-R7-004 & K-WAKE-R8-008: Record actual redaction/omission status
      // AND effective egress policy SHA-256 on review packet receipts!
      const packetEgressPolicy = buildEffectiveCloudEgressPolicy(deps.extraProtectedPaths, CLOUD_EGRESS_POLICY_VERSION);
      const receipt = recordReceipt({
        invocationId: updated.id,
        claimGeneration: updated.claimGeneration,
        enrollmentId: auth.enrollment.id,
        enrollmentGeneration: auth.enrollment.generation,
        inspectionKind: "packet",
        packetRepresentation: projected.packetRepresentation,
        packetSha256: projected.canonicalPacketSha256,
        externalPacketSha256: projected.externalPacketSha256,
        cloudEgressPolicyVersion: projected.cloudEgressPolicyVersion,
        cloudEgressPolicySha256: packetEgressPolicy.policySha256,
        omitted: projected.omitted,
        incomplete: projected.incomplete,
        ...(projected.inspectionLimitations.length > 0
          ? { reason: projected.inspectionLimitations.join(",") }
          : {}),
      });

      return {
        ok: true,
        invocationId: updated.id,
        state: updated.state,
        packetRepresentation: projected.packetRepresentation,
        canonicalPacketSha256: projected.canonicalPacketSha256,
        externalPacketSha256: projected.externalPacketSha256,
        cloudEgressPolicyVersion: projected.cloudEgressPolicyVersion,
        packet: projected.packet,
        inspectionReceiptId: receipt.id,
      };
    },

    /**
     * K-WAKE-R7-001, R7-002 & R7-003: Canonical full-submission diff inspection
     * through centralized invocation authority, effective cloud egress policy,
     * and durable `submission_diff` inspection receipt.
     */
    readSubmissionDiff(input: ReadInvocationSubmissionInput):
      | {
          ok: true;
          invocationId: string;
          submissionId: string;
          reviewEpoch: number;
          canonicalDiffSha256: string;
          externalDiffSha256: string;
          cloudEgressPolicyVersion: string;
          cloudEgressPolicySha256: string;
          projection: CloudSubmissionProjection;
          inspectionReceiptId: string;
        }
      | { ok: false; code: string; message: string } {
      const now = input.now ?? new Date();
      const auth = authorizeReviewerInvocationOperation({
        db: deps.db,
        reviewRoutes: deps.reviewRoutes,
        workspaces: deps.workspaces,
        principalRole: input.principalRole,
        authenticatedPrincipalId: input.authenticatedPrincipalId,
        connectionContext: input.connectionContext,
        requestedEnrollmentId: input.requestedEnrollmentId,
        invocationId: input.invocationId,
        fencingToken: input.fencingToken,
        operation: "read_snapshot",
        now,
      });
      if (!auth.ok || !auth.invocation) {
        return { ok: false, code: !auth.ok ? auth.code : "unknown", message: !auth.ok ? auth.message : "Unauthorized." };
      }

      const inv = invocations.markInspecting(input.invocationId, input.fencingToken, now);
      if (!inv) {
        return { ok: false, code: "claim_invalid", message: "Claim is invalid, expired, or superseded." };
      }
      if (inv.workSessionId !== input.workSessionId) {
        return {
          ok: false,
          code: "work_session_mismatch",
          message: `Invocation "${inv.id}" belongs to work session "${inv.workSessionId}", not "${input.workSessionId}".`,
        };
      }
      if (inv.submissionId && inv.submissionId !== input.submissionId) {
        return {
          ok: false,
          code: "submission_mismatch",
          message: `Invocation "${inv.id}" is bound to submission "${inv.submissionId}", not "${input.submissionId}".`,
        };
      }

      const session = deps.workSessions.get(inv.workSessionId);
      const submission = deps.workSessions.getSubmissions?.(inv.workSessionId).find((s) => s.id === input.submissionId)
        ?? (session?.latestSubmission?.id === input.submissionId ? session.latestSubmission : undefined);
      if (!submission) {
        return { ok: false, code: "submission_not_found", message: `Submission "${input.submissionId}" was not found.` };
      }
      if (input.reviewEpoch !== undefined && submission.reviewEpoch !== undefined && submission.reviewEpoch !== input.reviewEpoch) {
        return {
          ok: false,
          code: "review_epoch_mismatch",
          message: `Requested reviewEpoch ${input.reviewEpoch} does not match submission reviewEpoch ${submission.reviewEpoch}.`,
        };
      }
      const canonicalDiffSha256 = submission.diffSha256
        ?? createHash("sha256").update(submission.diff ?? "").digest("hex");
      if (input.diffSha256 && input.diffSha256 !== canonicalDiffSha256) {
        return {
          ok: false,
          code: "diff_sha_mismatch",
          message: `Requested diffSha256 does not match submission diffSha256.`,
        };
      }

      const projection = createWebUiSafeSubmissionProjection({
        diff: submission.diff ?? "",
        files: submission.files ?? [],
        message: submission.message ?? null,
        coverage: submission.coverage ?? null,
        extraProtectedPaths: deps.extraProtectedPaths,
      });
      const egressPolicy = buildEffectiveCloudEgressPolicy(deps.extraProtectedPaths, CLOUD_EGRESS_POLICY_VERSION);
      const omitted = projection.omittedProtectedCount > 0 || projection.redactionCount > 0;
      const incomplete = !projection.inspectionComplete;
      const receipt = recordReceipt({
        invocationId: inv.id,
        claimGeneration: inv.claimGeneration,
        enrollmentId: auth.enrollment.id,
        enrollmentGeneration: auth.enrollment.generation,
        inspectionKind: "submission_diff",
        packetRepresentation: "cloud_redacted_external",
        packetSha256: canonicalDiffSha256,
        externalPacketSha256: projection.cloudProjectionSha256,
        cloudEgressPolicyVersion: egressPolicy.version,
        cloudEgressPolicySha256: egressPolicy.policySha256,
        snapshotRef: submission.snapshotRef ?? submission.snapshotCommit,
        omitted,
        incomplete,
        ...(projection.inspectionLimitations.length > 0
          ? { reason: projection.inspectionLimitations.join(",") }
          : {}),
      });

      return {
        ok: true,
        invocationId: inv.id,
        submissionId: submission.id,
        reviewEpoch: submission.reviewEpoch ?? 0,
        canonicalDiffSha256,
        externalDiffSha256: projection.cloudProjectionSha256,
        cloudEgressPolicyVersion: egressPolicy.version,
        cloudEgressPolicySha256: egressPolicy.policySha256,
        projection,
        inspectionReceiptId: receipt.id,
      };
    },

    async readSnapshotFile(input: {
      principalRole?: string;
      authenticatedPrincipalId?: string;
      connectionContext?: ConnectionContext;
      requestedEnrollmentId?: string;
      invocationId: string;
      fencingToken: string;
      snapshotRef: string;
      relativePath: string;
      offset?: number;
      limit?: number;
      now?: Date;
    }): Promise<
      | {
          ok: true;
          snapshotRef: string;
          relativePath: string;
          omitted: boolean;
          binary?: boolean;
          truncated?: boolean;
          totalBytes?: number;
          canonicalContentSha256?: string;
          canonicalTotalBytes?: number;
          externalContentSha256?: string;
          externalTotalBytes?: number;
          offsetBytes?: number;
          returnedBytes?: number;
          nextOffsetBytes?: number;
          inspectionComplete: boolean;
          content?: string;
          reason?: string;
          inspectionReceiptId: string;
        }
      | { ok: false; code: string; message: string }
    > {
      const now = input.now ?? new Date();
      if (input.relativePath.includes("..") || input.relativePath.startsWith("/") || input.relativePath.includes("\\") || input.relativePath.includes("\0")) {
        return { ok: false, code: "invalid_path", message: "relativePath must be a normalized workspace-relative path." };
      }

      const auth = authorizeReviewerInvocationOperation({
        db: deps.db,
        reviewRoutes: deps.reviewRoutes,
        workspaces: deps.workspaces,
        principalRole: input.principalRole,
        authenticatedPrincipalId: input.authenticatedPrincipalId,
        connectionContext: input.connectionContext,
        requestedEnrollmentId: input.requestedEnrollmentId,
        invocationId: input.invocationId,
        fencingToken: input.fencingToken,
        operation: "read_snapshot",
        now,
      });
      if (!auth.ok || !auth.invocation) {
        return { ok: false, code: !auth.ok ? auth.code : "unknown", message: !auth.ok ? auth.message : "Unauthorized." };
      }

      const inv = invocations.markInspecting(input.invocationId, input.fencingToken, now);
      if (!inv) {
        return { ok: false, code: "claim_invalid", message: "Claim is invalid, expired, or superseded." };
      }

      const handoff = inv.handoffId ? deps.reviewRoutes?.getHandoffById(inv.handoffId) : undefined;
      const session = deps.workSessions.get(inv.workSessionId);
      const submission = session?.latestSubmission;
      if (!handoff || !submission) {
        return { ok: false, code: "submission_not_found", message: "Submission or handoff not found for invocation." };
      }
      const submissionRef = submission.snapshotRef ?? submission.snapshotCommit ?? "";
      if (input.snapshotRef !== handoff.snapshotRef || input.snapshotRef !== submissionRef) {
        return {
          ok: false,
          code: "snapshot_mismatch",
          message: `Snapshot mismatch: requested "${input.snapshotRef}" does not match handoff "${handoff.snapshotRef}" and submission "${submissionRef}".`,
        };
      }

      if (isCloudProtectedPath(input.relativePath, deps.extraProtectedPaths)) {
        const receipt = recordReceipt({
          invocationId: inv.id,
          claimGeneration: inv.claimGeneration,
          enrollmentId: auth.enrollment.id,
          enrollmentGeneration: auth.enrollment.generation,
          inspectionKind: "snapshot_file",
          snapshotRef: input.snapshotRef,
          relativePath: "[omitted]",
          omitted: true,
          incomplete: true,
          reason: "protected_paths_omitted",
        });
        return {
          ok: true,
          snapshotRef: input.snapshotRef,
          relativePath: "[omitted]",
          omitted: true,
          inspectionComplete: false,
          reason: "protected_paths_omitted",
          inspectionReceiptId: receipt.id,
        };
      }

      if (!deps.reviewCheckpoints || !deps.workspaces) {
        return { ok: false, code: "checkpoint_service_unavailable", message: "Review checkpoint service is unavailable." };
      }

      const ws = deps.workspaces.getWorkspace(inv.workspaceSessionId);
      const egressPolicy = buildEffectiveCloudEgressPolicy(deps.extraProtectedPaths, CLOUD_EGRESS_POLICY_VERSION);
      try {
        // K-WAKE-R8-004: Always retrieve the COMPLETE bounded canonical file for
        // cloud projection before external pagination. Never fall back to
        // page-local redaction or operate on a silently truncated prefix!
        const completeRead = typeof deps.reviewCheckpoints.readCompleteFile === "function"
          ? await deps.reviewCheckpoints.readCompleteFile({
              workspaceId: inv.workspaceSessionId,
              root: ws.root,
              snapshotKind: handoff.snapshotKind,
              snapshotRef: input.snapshotRef,
              relativePath: input.relativePath,
            })
          : await (async () => {
              const fallback = await deps.reviewCheckpoints!.readFile({
                workspaceId: inv.workspaceSessionId,
                root: ws.root,
                snapshotKind: handoff.snapshotKind,
                snapshotRef: input.snapshotRef,
                relativePath: input.relativePath,
                offset: 0,
              });
              if (fallback.binary) {
                return {
                  snapshotKind: fallback.snapshotKind,
                  snapshotRef: fallback.snapshotRef,
                  relativePath: fallback.relativePath,
                  complete: false,
                  binary: true,
                  totalBytes: fallback.totalBytes,
                  reason: "binary_file_uninspectable",
                };
              }
              if (fallback.truncated || fallback.content === undefined) {
                return {
                  snapshotKind: fallback.snapshotKind,
                  snapshotRef: fallback.snapshotRef,
                  relativePath: fallback.relativePath,
                  complete: false,
                  binary: false,
                  totalBytes: fallback.totalBytes,
                  reason: fallback.content === undefined
                    ? "file_exceeds_max_snapshot_size"
                    : "complete_cloud_projection_unavailable",
                };
              }
              return {
                snapshotKind: fallback.snapshotKind,
                snapshotRef: fallback.snapshotRef,
                relativePath: fallback.relativePath,
                complete: true,
                binary: false,
                totalBytes: fallback.totalBytes,
                content: Buffer.from(fallback.content, "utf8"),
              };
            })();

        // K-WAKE-R3-012: Revalidate active claim & enrollment AFTER async snapshot read
        // and BEFORE returning content so revocation/cancellation during read blocks egress!
        const postAuth = authorizeReviewerInvocationOperation({
          db: deps.db,
          reviewRoutes: deps.reviewRoutes,
          workspaces: deps.workspaces,
          principalRole: input.principalRole,
          authenticatedPrincipalId: input.authenticatedPrincipalId,
          connectionContext: input.connectionContext,
          requestedEnrollmentId: input.requestedEnrollmentId,
          invocationId: input.invocationId,
          fencingToken: input.fencingToken,
          operation: "read_snapshot",
          now: new Date(),
        });
        if (!postAuth.ok) {
          return {
            ok: false,
            code: postAuth.code,
            message: `Snapshot read aborted: authority changed during async inspection (${postAuth.message}).`,
          };
        }

        if (completeRead.binary) {
          const receipt = recordReceipt({
            invocationId: inv.id,
            claimGeneration: inv.claimGeneration,
            enrollmentId: auth.enrollment.id,
            enrollmentGeneration: auth.enrollment.generation,
            inspectionKind: "snapshot_file",
            cloudEgressPolicyVersion: egressPolicy.version,
            cloudEgressPolicySha256: egressPolicy.policySha256,
            snapshotRef: input.snapshotRef,
            relativePath: completeRead.relativePath,
            totalBytes: completeRead.totalBytes,
            omitted: false,
            incomplete: true,
            reason: "binary_file_uninspectable",
          });
          return {
            ok: true,
            snapshotRef: input.snapshotRef,
            relativePath: completeRead.relativePath,
            omitted: false,
            binary: true,
            truncated: false,
            totalBytes: completeRead.totalBytes,
            canonicalTotalBytes: completeRead.totalBytes,
            inspectionComplete: false,
            reason: "binary_file_uninspectable",
            inspectionReceiptId: receipt.id,
          };
        }

        if (!completeRead.complete || !completeRead.content) {
          const blockReason = completeRead.reason ?? "complete_cloud_projection_unavailable";
          const receipt = recordReceipt({
            invocationId: inv.id,
            claimGeneration: inv.claimGeneration,
            enrollmentId: auth.enrollment.id,
            enrollmentGeneration: auth.enrollment.generation,
            inspectionKind: "snapshot_file",
            cloudEgressPolicyVersion: egressPolicy.version,
            cloudEgressPolicySha256: egressPolicy.policySha256,
            snapshotRef: input.snapshotRef,
            relativePath: completeRead.relativePath,
            totalBytes: completeRead.totalBytes,
            omitted: false,
            incomplete: true,
            reason: blockReason,
          });
          return {
            ok: true,
            snapshotRef: input.snapshotRef,
            relativePath: completeRead.relativePath,
            omitted: false,
            binary: false,
            truncated: true,
            totalBytes: completeRead.totalBytes,
            canonicalTotalBytes: completeRead.totalBytes,
            inspectionComplete: false,
            reason: blockReason,
            inspectionReceiptId: receipt.id,
          };
        }

        // K-WAKE-R8-004, R8-005 & R9-008: Strictly validate UTF-8 losslessly before
        // constructing an approval-eligible textual projection!
        const canonicalBuf = completeRead.content;
        const canonicalTotalBytes = canonicalBuf.byteLength;
        const canonicalContentSha256 = createHash("sha256").update(canonicalBuf).digest("hex");
        let canonicalText: string;
        try {
          canonicalText = new TextDecoder("utf-8", { fatal: true }).decode(canonicalBuf);
        } catch {
          const receipt = recordReceipt({
            invocationId: inv.id,
            claimGeneration: inv.claimGeneration,
            enrollmentId: auth.enrollment.id,
            enrollmentGeneration: auth.enrollment.generation,
            inspectionKind: "snapshot_file",
            packetSha256: canonicalContentSha256,
            cloudEgressPolicyVersion: egressPolicy.version,
            cloudEgressPolicySha256: egressPolicy.policySha256,
            snapshotRef: input.snapshotRef,
            relativePath: completeRead.relativePath,
            totalBytes: canonicalTotalBytes,
            omitted: false,
            incomplete: true,
            reason: "unsupported_text_encoding",
          });
          return {
            ok: true,
            snapshotRef: input.snapshotRef,
            relativePath: completeRead.relativePath,
            omitted: false,
            binary: false,
            truncated: false,
            totalBytes: canonicalTotalBytes,
            canonicalContentSha256,
            canonicalTotalBytes,
            inspectionComplete: false,
            reason: "unsupported_text_encoding",
            inspectionReceiptId: receipt.id,
          };
        }
        const fullRedacted = redactCloudTextWithMeta(canonicalText);
        const wasRedacted = fullRedacted.redactionCount > 0;
        const externalBuf = wasRedacted ? Buffer.from(fullRedacted.text, "utf8") : canonicalBuf;
        const externalTotalBytes = externalBuf.byteLength;
        const externalContentSha256 = wasRedacted
          ? createHash("sha256").update(externalBuf).digest("hex")
          : canonicalContentSha256;

        const requestedOffset = Math.max(0, input.offset ?? 0);
        const requestedLimit = input.limit !== undefined ? Math.max(1, Math.min(input.limit, 200_000)) : undefined;
        const page = sliceUtf8BytesSafe(externalBuf, requestedOffset, requestedLimit);
        const isPartial = page.truncated || page.offsetBytes > 0;

        const receipt = recordReceipt({
          invocationId: inv.id,
          claimGeneration: inv.claimGeneration,
          enrollmentId: auth.enrollment.id,
          enrollmentGeneration: auth.enrollment.generation,
          inspectionKind: "snapshot_file",
          packetRepresentation: "cloud_redacted_external",
          packetSha256: canonicalContentSha256,
          externalPacketSha256: externalContentSha256,
          cloudEgressPolicyVersion: egressPolicy.version,
          cloudEgressPolicySha256: egressPolicy.policySha256,
          snapshotRef: input.snapshotRef,
          relativePath: completeRead.relativePath,
          byteOffset: page.offsetBytes,
          byteLength: page.returnedBytes,
          totalBytes: canonicalTotalBytes,
          omitted: wasRedacted,
          incomplete: wasRedacted || isPartial,
          ...(wasRedacted
            ? { reason: "secret_values_redacted" }
            : isPartial
              ? { reason: "paginated_partial_read" }
              : {}),
        });

        // Compute merged UTF-8 byte-range coverage for this file across all non-omitted
        // reads in this claim generation under the current effective egress policy.
        const claimReceipts = listReceiptsForClaim(inv.id, inv.claimGeneration)
          .filter((r) =>
            r.inspectionKind === "snapshot_file"
            && r.relativePath === completeRead.relativePath
            && r.snapshotRef === input.snapshotRef
            && r.reason !== "snapshot_read_failed"
            && (!r.cloudEgressPolicySha256 || r.cloudEgressPolicySha256 === egressPolicy.policySha256),
          );
        const anyOmittedForFile = wasRedacted || claimReceipts.some((r) => r.omitted);
        const fileRanges = claimReceipts
          .filter((r) => r.byteOffset !== undefined && r.byteLength !== undefined && !r.omitted)
          .map((r) => ({ offset: r.byteOffset!, length: r.byteLength! }));
        const fullyCovered = !anyOmittedForFile && isByteRangeFullyCovered(fileRanges, canonicalTotalBytes);

        return {
          ok: true,
          snapshotRef: input.snapshotRef,
          relativePath: completeRead.relativePath,
          omitted: wasRedacted,
          binary: false,
          truncated: page.truncated,
          totalBytes: canonicalTotalBytes,
          canonicalContentSha256,
          canonicalTotalBytes,
          externalContentSha256,
          externalTotalBytes,
          offsetBytes: page.offsetBytes,
          returnedBytes: page.returnedBytes,
          ...(page.nextOffsetBytes !== undefined ? { nextOffsetBytes: page.nextOffsetBytes } : {}),
          inspectionComplete: fullyCovered,
          content: page.content,
          ...(wasRedacted ? { reason: "secret_values_redacted" } : {}),
          inspectionReceiptId: receipt.id,
        };
      } catch (error) {
        recordReceipt({
          invocationId: inv.id,
          claimGeneration: inv.claimGeneration,
          enrollmentId: auth.enrollment.id,
          enrollmentGeneration: auth.enrollment.generation,
          inspectionKind: "snapshot_file",
          snapshotRef: input.snapshotRef,
          relativePath: input.relativePath,
          omitted: false,
          incomplete: true,
          reason: "snapshot_read_failed",
        });
        return {
          ok: false,
          code: "snapshot_read_failed",
          message: `Failed to read ${input.relativePath} from snapshot ${input.snapshotRef}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },

    /**
     * K-WAKE-R3-011, K-WAKE-R3-012 & K-WAKE-R4-011: Server-owned inspection
     * completeness evaluator against the canonical required-evidence manifest.
     * Automated approval is DENIED if:
     * - No valid packet inspection receipt exists for this `(invocationId, claimGeneration)`
     *   under the current `CLOUD_EGRESS_POLICY_VERSION`.
     * - Any inspection receipt recorded a protected-path omission or failed/binary/oversized read.
     * - Any paginated snapshot file read in this claim has incomplete byte-range coverage.
     * - Any file in `requiredSnapshotFiles` has NO matching complete snapshot_file receipt.
     * - Any changed or uncovered path in the submission is a cloud-protected path.
     */
    evaluateApprovalInspectionCompleteness(input: {
      invocationId: string;
      claimGeneration: number;
      expectedPacketSha256?: string;
      expectedSnapshotRef?: string;
      expectedDiffSha256?: string;
      requiresSubmissionDiff?: boolean;
      changedFilePaths?: readonly string[];
      uncoveredPaths?: readonly string[];
      requiredSnapshotFiles?: readonly string[];
    }):
      | { complete: true; manifestSha256: string; packetReceiptId: string; externalPacketSha256?: string; cloudEgressPolicyVersion: string }
      | { complete: false; reason: string } {
      const inv = invocations.get(input.invocationId);
      let persistedManifest: import("./inspection-manifest.js").ReviewInspectionManifest | undefined;
      if (inv?.inspectionManifestJson) {
        const parsed = parseReviewInspectionManifest(inv.inspectionManifestJson);
        if (!parsed.ok) {
          return { complete: false, reason: `Automated approval denied: ${parsed.reason}` };
        }
        persistedManifest = parsed.manifest;
      }
      const receipts = listReceiptsForClaim(input.invocationId, input.claimGeneration);
      return evaluateCanonicalInspectionEvidence({
        receipts,
        manifest: persistedManifest,
        requiresImmutableInspectionManifest: Boolean(inv?.requiresImmutableInspectionManifest),
        db: deps.db,
        expectedPacketSha256: input.expectedPacketSha256,
        expectedManifestSha256: inv?.inspectionManifestSha256,
        expectedSnapshotRef: input.expectedSnapshotRef,
        expectedDiffSha256: input.expectedDiffSha256,
        requiresSubmissionDiff: input.requiresSubmissionDiff,
        changedFilePaths: input.changedFilePaths,
        uncoveredPaths: input.uncoveredPaths,
        requiredSnapshotFiles: input.requiredSnapshotFiles,
        extraProtectedPaths: deps.extraProtectedPaths,
      });
    },
  };
}
