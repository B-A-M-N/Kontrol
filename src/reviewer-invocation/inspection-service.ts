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
  isCloudProtectedPath,
  redactCloudText,
  sanitizeCloudReviewPayload,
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
} from "./inspection-manifest.js";
import { createInvocationProtocolPacketReader, type InvocationProtocolPacketReader } from "./protocol-packet-reader.js";
export { isByteRangeFullyCovered };
import { createSupervisorModelDecisionStore } from "../supervisor-model/decision-store.js";
import type { InvocationInspectionReceipt } from "./types.js";

export interface ExtendedInspectionReceipt extends InvocationInspectionReceipt {
  externalPacketSha256?: string;
  cloudEgressPolicyVersion?: string;
  byteOffset?: number;
  byteLength?: number;
  totalBytes?: number;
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
        snapshotKind?: "git" | "filesystem";
        snapshotRef?: string;
        snapshotCommit?: string;
        diff?: string;
        files?: Array<{ path: string }>;
        coverage?: { uncoveredPaths?: string[] };
      };
    } | undefined;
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
        // K-WAKE-R5-011 & K-WAKE-R6-003: Keep mutable `liveStatus` OUT of the
        // immutable external packet representation, AND detect whether cloud
        // sanitization redacted/omitted decision-critical content!
        const rawCanonicalJson = JSON.stringify(built.canonicalPacket);
        const externalPacket = sanitizeCloudReviewPayload(built.canonicalPacket);
        const sanitizedJson = JSON.stringify(externalPacket);
        const redactionOccurred = sanitizedJson !== rawCanonicalJson;
        const externalSha = createHash("sha256").update(sanitizedJson).digest("hex");
        const receipt = recordReceipt({
          invocationId: updated.id,
          claimGeneration: updated.claimGeneration,
          enrollmentId: auth.enrollment.id,
          enrollmentGeneration: auth.enrollment.generation,
          inspectionKind: "packet",
          packetRepresentation: "cloud_redacted_external",
          packetSha256: canonicalSha,
          externalPacketSha256: externalSha,
          cloudEgressPolicyVersion: CLOUD_EGRESS_POLICY_VERSION,
          omitted: redactionOccurred,
          incomplete: redactionOccurred,
          ...(redactionOccurred ? { reason: "cloud_egress_redacted_content" } : {}),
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
          externalPacketSha256: externalSha,
          cloudEgressPolicyVersion: CLOUD_EGRESS_POLICY_VERSION,
          packet: externalPacket,
          inspectionReceiptId: receipt.id,
        };
      }

      const projected = projectExternalReviewPacket(deps.reviewRoutes, updated.handoffId);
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
        omitted: false,
        incomplete: false,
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
      try {
        const readResult = await deps.reviewCheckpoints.readFile({
          workspaceId: inv.workspaceSessionId,
          root: ws.root,
          snapshotKind: handoff.snapshotKind,
          snapshotRef: input.snapshotRef,
          relativePath: input.relativePath,
          offset: input.offset,
          limit: input.limit,
        });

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

        if (readResult.binary) {
          const receipt = recordReceipt({
            invocationId: inv.id,
            claimGeneration: inv.claimGeneration,
            enrollmentId: auth.enrollment.id,
            enrollmentGeneration: auth.enrollment.generation,
            inspectionKind: "snapshot_file",
            snapshotRef: input.snapshotRef,
            relativePath: readResult.relativePath,
            totalBytes: readResult.totalBytes,
            omitted: false,
            incomplete: true,
            reason: "binary_file_uninspectable",
          });
          return {
            ok: true,
            snapshotRef: input.snapshotRef,
            relativePath: readResult.relativePath,
            omitted: false,
            binary: true,
            truncated: false,
            totalBytes: readResult.totalBytes,
            inspectionComplete: false,
            reason: "binary_file_uninspectable",
            inspectionReceiptId: receipt.id,
          };
        }

        if (readResult.truncated && readResult.content === undefined) {
          const receipt = recordReceipt({
            invocationId: inv.id,
            claimGeneration: inv.claimGeneration,
            enrollmentId: auth.enrollment.id,
            enrollmentGeneration: auth.enrollment.generation,
            inspectionKind: "snapshot_file",
            snapshotRef: input.snapshotRef,
            relativePath: readResult.relativePath,
            totalBytes: readResult.totalBytes,
            omitted: false,
            incomplete: true,
            reason: "file_exceeds_max_snapshot_size",
          });
          return {
            ok: true,
            snapshotRef: input.snapshotRef,
            relativePath: readResult.relativePath,
            omitted: false,
            binary: false,
            truncated: true,
            totalBytes: readResult.totalBytes,
            inspectionComplete: false,
            reason: "file_exceeds_max_snapshot_size",
            inspectionReceiptId: receipt.id,
          };
        }

        const rawContent = readResult.content ?? "";
        const redacted = redactCloudText(rawContent);
        const offset = Math.max(0, input.offset ?? 0);
        const byteLength = Buffer.byteLength(rawContent, "utf8");
        const isPartial = readResult.truncated || offset > 0;

        const receipt = recordReceipt({
          invocationId: inv.id,
          claimGeneration: inv.claimGeneration,
          enrollmentId: auth.enrollment.id,
          enrollmentGeneration: auth.enrollment.generation,
          inspectionKind: "snapshot_file",
          snapshotRef: input.snapshotRef,
          relativePath: readResult.relativePath,
          byteOffset: offset,
          byteLength,
          totalBytes: readResult.totalBytes,
          omitted: false,
          incomplete: isPartial,
          ...(isPartial ? { reason: "paginated_partial_read" } : {}),
        });

        // Compute merged range coverage for this file across all reads in this claim generation.
        const fileRanges = listReceiptsForClaim(inv.id, inv.claimGeneration)
          .filter((r) =>
            r.inspectionKind === "snapshot_file"
            && r.relativePath === readResult.relativePath
            && r.snapshotRef === input.snapshotRef
            && r.byteOffset !== undefined
            && r.byteLength !== undefined
            && !r.omitted
            && r.reason !== "snapshot_read_failed",
          )
          .map((r) => ({ offset: r.byteOffset!, length: r.byteLength! }));
        const fullyCovered = isByteRangeFullyCovered(fileRanges, readResult.totalBytes);

        return {
          ok: true,
          snapshotRef: input.snapshotRef,
          relativePath: readResult.relativePath,
          omitted: false,
          binary: false,
          truncated: readResult.truncated,
          totalBytes: readResult.totalBytes,
          inspectionComplete: fullyCovered,
          content: redacted,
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
      changedFilePaths?: readonly string[];
      uncoveredPaths?: readonly string[];
      requiredSnapshotFiles?: readonly string[];
    }):
      | { complete: true; manifestSha256: string; packetReceiptId: string; externalPacketSha256?: string; cloudEgressPolicyVersion: string }
      | { complete: false; reason: string } {
      const receipts = listReceiptsForClaim(input.invocationId, input.claimGeneration);
      return evaluateCanonicalInspectionEvidence({
        receipts,
        expectedPacketSha256: input.expectedPacketSha256,
        changedFilePaths: input.changedFilePaths,
        uncoveredPaths: input.uncoveredPaths,
        requiredSnapshotFiles: input.requiredSnapshotFiles,
        extraProtectedPaths: deps.extraProtectedPaths,
      });
    },
  };
}
