/**
 * Unified Invocation + Canonical Handoff Claim Service (K-WAKE-R2-008, K-WAKE-R3-007, K-WAKE-R3-008).
 *
 * Guarantees:
 * - Acquiring, renewing, and releasing an invocation claim and its underlying
 *   canonical `review_handoffs` claim happen in ONE SQLite transaction.
 * - For review invocations, canonical handoff acquisition is MANDATORY — if
 *   missing or non-claimable, the entire claim transaction rolls back.
 * - `clientMutationId` persists an immutable request fingerprint + minimal
 *   recovery identity (never duplicating serialized packet payloads). Replays
 *   validate fingerprint, enrollment generation, and live claim state so stale
 *   or expired fencing tokens are NEVER returned as valid claims.
 */
import { createHash } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import { projectCloudPacketWithMeta } from "../review-browser/webui-cloud-projection.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import {
  authorizeReviewerInvocationOperation,
  resolveWorkspaceProjectKeys,
} from "./authority.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import type { ReviewerInvocation } from "./types.js";

export const CLOUD_EGRESS_POLICY_VERSION = "cloud-egress:v2";

export interface ClaimServiceDeps {
  db: DatabaseHandle;
  reviewRoutes?: ReviewRouteStore;
  workspaces?: WorkspaceRegistry;
  extraProtectedPaths?: readonly string[];
}

export interface ClaimInvocationResult {
  ok: true;
  status: "claimed" | "no_pending_review" | "pickup_scan_incomplete" | "already_settled";
  continuationAvailable?: boolean;
  continuationToken?: string;
  recoveredFromIdempotency?: boolean;
  invocation?: ReviewerInvocation;
  fencingToken?: string;
  leaseExpiresAt?: string;
  snapshotKind?: string;
  snapshotRef?: string;
  packet?: Record<string, unknown>;
  packetRepresentation?: "cloud_redacted_external";
  canonicalPacketSha256?: string;
  externalPacketSha256?: string;
  cloudEgressPolicyVersion?: string;
  settlementVerdict?: string;
  settlementFeedbackId?: string;
}

export type ClaimServiceError = { ok: false; code: string; message: string };

/** Single canonical external packet projector shared by claim & inspection services (K-WAKE-R3-013, K-WAKE-R7-002, K-WAKE-R7-004). */
export function projectExternalReviewPacket(
  reviewRoutes: ReviewRouteStore | undefined,
  handoffId: string | undefined,
  extraProtectedPaths?: readonly string[],
):
  | {
      ok: true;
      packet: Record<string, unknown>;
      canonicalPacketSha256: string;
      externalPacketSha256: string;
      packetRepresentation: "cloud_redacted_external";
      cloudEgressPolicyVersion: string;
      cloudEgressPolicySha256: string;
      omitted: boolean;
      incomplete: boolean;
      redactionCount: number;
      omittedProtectedPaths: string[];
      inspectionLimitations: string[];
    }
  | { ok: false; code: "packet_unavailable" | "packet_integrity_failed"; message: string } {
  if (!handoffId || !reviewRoutes) {
    return { ok: false, code: "packet_unavailable", message: "Canonical review packet store or handoffId unavailable." };
  }
  const lookup = reviewRoutes.getCanonicalReviewPacketByHandoff
    ? reviewRoutes.getCanonicalReviewPacketByHandoff(handoffId)
    : (() => {
        const raw = reviewRoutes.getReviewPacketByHandoff(handoffId);
        if (!raw) return { ok: false as const, code: "packet_unavailable" as const, message: "Canonical review packet not found." };
        return {
          ok: true as const,
          packet: raw,
          payloadSha256: createHash("sha256").update(JSON.stringify(raw)).digest("hex"),
        };
      })();
  if (!lookup.ok) return lookup;
  const projected = projectCloudPacketWithMeta(lookup.packet, extraProtectedPaths, CLOUD_EGRESS_POLICY_VERSION);
  const omitted = projected.omittedProtectedPaths.length > 0 || projected.redactionCount > 0;
  return {
    ok: true,
    packet: projected.packet,
    canonicalPacketSha256: lookup.payloadSha256,
    externalPacketSha256: projected.externalPacketSha256,
    packetRepresentation: "cloud_redacted_external",
    cloudEgressPolicyVersion: CLOUD_EGRESS_POLICY_VERSION,
    cloudEgressPolicySha256: projected.egressPolicy.policySha256,
    omitted,
    incomplete: !projected.requiredEvidenceComplete,
    redactionCount: projected.redactionCount,
    omittedProtectedPaths: projected.omittedProtectedPaths,
    inspectionLimitations: projected.inspectionLimitations,
  };
}

export function createInvocationClaimService(deps: ClaimServiceDeps) {
  const invocations = new ReviewerInvocationStore(deps.db);

  return {
    claim(input: {
      principalRole?: string;
      authenticatedPrincipalId?: string;
      connectionContext?: ConnectionContext;
      requestedEnrollmentId?: string;
      invocationId?: string;
      clientMutationId?: string;
      leaseMs?: number;
      continuationToken?: string;
      now?: Date;
    }): ClaimInvocationResult | ClaimServiceError {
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
        operation: "claim",
        now,
      });
      if (!auth.ok) return auth;

      const mutationId = input.clientMutationId?.trim();
      const requestFingerprint = createHash("sha256")
        .update(JSON.stringify({
          op: input.invocationId ? "claim_review_invocation" : "claim_next_review",
          enrollmentId: auth.enrollment.id,
          invocationId: input.invocationId ?? null,
          leaseMs: input.leaseMs ?? null,
        }))
        .digest("hex");

      try {
        return deps.db.sqlite.transaction((): ClaimInvocationResult | ClaimServiceError => {
          // K-WAKE-R3-007: Fingerprint & live-state validated claim idempotency replay.
          if (mutationId) {
            const existing = deps.db.sqlite.prepare(`
              select request_fingerprint as requestFingerprint,
                     enrollment_generation as enrollmentGeneration,
                     invocation_id as invocationId,
                     fencing_token as fencingToken,
                     claim_generation as claimGeneration
                from reviewer_invocation_claim_idempotency
               where principal_id = ? and enrollment_id = ? and client_mutation_id = ?
               limit 1
            `).get(auth.principalId, auth.enrollment.id, mutationId) as {
              requestFingerprint?: string;
              enrollmentGeneration?: number;
              invocationId?: string;
              fencingToken?: string;
              claimGeneration?: number;
            } | undefined;
            if (existing?.invocationId) {
              if (existing.requestFingerprint && existing.requestFingerprint !== requestFingerprint) {
                return {
                  ok: false,
                  code: "idempotency_conflict",
                  message: `clientMutationId "${mutationId}" was already used with a different claim request.`,
                };
              }
              if (
                existing.enrollmentGeneration !== undefined
                && existing.enrollmentGeneration !== auth.enrollment.generation
              ) {
                return {
                  ok: false,
                  code: "stale_enrollment_generation",
                  message: `Claim idempotency record was created under enrollment generation ${existing.enrollmentGeneration}, but current generation is ${auth.enrollment.generation}.`,
                };
              }
              const liveInv = invocations.get(existing.invocationId);
              if (!liveInv) {
                return { ok: false, code: "claim_superseded", message: "Previously claimed invocation no longer exists." };
              }
              if (liveInv.state === "settled") {
                const receipt = invocations.getSettlementReceipt(liveInv.id);
                return {
                  ok: true,
                  status: "already_settled",
                  recoveredFromIdempotency: true,
                  invocation: liveInv,
                  ...(receipt?.verdict ? { settlementVerdict: receipt.verdict } : {}),
                  ...(receipt?.feedbackId ? { settlementFeedbackId: receipt.feedbackId } : {}),
                };
              }
              if (liveInv.state === "superseded" || liveInv.state === "cancelled" || liveInv.state === "expired") {
                return {
                  ok: false,
                  code: "claim_superseded",
                  message: `Previously claimed invocation ${liveInv.id} is now ${liveInv.state}.`,
                };
              }
              const isLiveValid =
                (liveInv.state === "picked_up" || liveInv.state === "inspecting")
                && liveInv.claimFencingToken === existing.fencingToken
                && liveInv.claimGeneration === existing.claimGeneration
                && Boolean(liveInv.claimLeaseExpiresAt)
                && Date.parse(liveInv.claimLeaseExpiresAt!) > now.getTime();
              if (!isLiveValid) {
                return {
                  ok: false,
                  code: "claim_expired",
                  message: `Previously acquired claim for invocation ${liveInv.id} has expired or been released.`,
                };
              }
              const handoff = liveInv.handoffId ? deps.reviewRoutes?.getHandoffById(liveInv.handoffId) : undefined;
              const projected = liveInv.resourceKind === "review"
                ? projectExternalReviewPacket(deps.reviewRoutes, liveInv.handoffId, deps.extraProtectedPaths)
                : undefined;
              return {
                ok: true,
                status: "claimed",
                recoveredFromIdempotency: true,
                invocation: liveInv,
                fencingToken: existing.fencingToken,
                leaseExpiresAt: liveInv.claimLeaseExpiresAt,
                ...(handoff ? { snapshotKind: handoff.snapshotKind, snapshotRef: handoff.snapshotRef } : {}),
                ...(projected?.ok ? {
                  packet: projected.packet,
                  packetRepresentation: projected.packetRepresentation,
                  canonicalPacketSha256: projected.canonicalPacketSha256,
                  externalPacketSha256: projected.externalPacketSha256,
                  cloudEgressPolicyVersion: projected.cloudEgressPolicyVersion,
                } : {}),
              };
            }
          }

          const claimed = invocations.claimAtomic({
            enrollment: auth.enrollment,
            principalId: auth.principalId,
            invocationId: input.invocationId,
            leaseMs: input.leaseMs,
            continuationToken: input.continuationToken,
            projectKeysByWorkspace: (wsId) => resolveWorkspaceProjectKeys(deps.workspaces, wsId),
            now,
          });
          if (!claimed.claimed) {
            if (claimed.reason === "no_pending_review") {
              return { ok: true, status: "no_pending_review" };
            }
            if (claimed.reason === "pickup_scan_incomplete") {
              return {
                ok: true,
                status: "pickup_scan_incomplete",
                continuationAvailable: true,
                ...(claimed.continuationToken ? { continuationToken: claimed.continuationToken } : {}),
              };
            }
            return {
              ok: false,
              code: claimed.reason,
              message: `Unable to claim review invocation (${claimed.reason}).`,
            };
          }

          const inv = claimed.invocation;
          const effectiveLeaseMs = inv.claimLeaseExpiresAt
            ? Math.max(10_000, Date.parse(inv.claimLeaseExpiresAt) - now.getTime())
            : input.leaseMs;

          // K-WAKE-R3-008: For review invocations, canonical handoff acquisition is MANDATORY.
          // If the handoff is missing or non-claimable, throw to roll back the entire transaction!
          let snapshotKind: string | undefined;
          let snapshotRef: string | undefined;
          if (inv.resourceKind === "review" && deps.reviewRoutes) {
            if (!inv.handoffId) {
              throw new Error(`handoff_missing: Review invocation ${inv.id} has no canonical handoffId.`);
            }
            const handoffBefore = deps.reviewRoutes.getHandoffById(inv.handoffId);
            if (!handoffBefore) {
              throw new Error(`handoff_missing: Canonical review handoff ${inv.handoffId} was not found.`);
            }
            const ownerCtx = `enrollment:${auth.enrollment.id}`;
            if (!["queued", "awaiting_attachment", "ready", "claimed"].includes(handoffBefore.status)) {
              throw new Error(`handoff_unclaimable: Canonical review handoff ${handoffBefore.id} is in state "${handoffBefore.status}".`);
            }
            const claimedHandoff = deps.reviewRoutes.claimHandoff({
              handoffId: handoffBefore.id,
              expectedRevision: handoffBefore.revision,
              principalId: auth.principalId,
              ownerContextId: ownerCtx,
              claimLeaseMs: effectiveLeaseMs,
            });
            // Synchronize exact deadline across both records.
            if (inv.claimLeaseExpiresAt && claimedHandoff.claimExpiresAt !== inv.claimLeaseExpiresAt) {
              deps.db.sqlite.prepare(`
                update review_handoffs set claim_expires_at = ? where id = ?
              `).run(inv.claimLeaseExpiresAt, claimedHandoff.id);
            }
            snapshotKind = claimedHandoff.snapshotKind;
            snapshotRef = claimedHandoff.snapshotRef;
          }

          const projected = inv.resourceKind === "review"
            ? projectExternalReviewPacket(deps.reviewRoutes, inv.handoffId, deps.extraProtectedPaths)
            : undefined;

          const result: ClaimInvocationResult = {
            ok: true,
            status: "claimed",
            invocation: inv,
            fencingToken: claimed.fencingToken,
            leaseExpiresAt: inv.claimLeaseExpiresAt,
            ...(snapshotKind ? { snapshotKind } : {}),
            ...(snapshotRef ? { snapshotRef } : {}),
            ...(projected?.ok ? {
              packet: projected.packet,
              packetRepresentation: projected.packetRepresentation,
              canonicalPacketSha256: projected.canonicalPacketSha256,
              externalPacketSha256: projected.externalPacketSha256,
              cloudEgressPolicyVersion: projected.cloudEgressPolicyVersion,
            } : {}),
          };

          if (mutationId) {
            // Persist minimal recovery identity only (never duplicate serialized packet).
            deps.db.sqlite.prepare(`
              insert into reviewer_invocation_claim_idempotency
                (principal_id, enrollment_id, client_mutation_id, request_fingerprint, enrollment_generation, invocation_id, fencing_token, claim_generation, response_json, created_at)
              values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              auth.principalId,
              auth.enrollment.id,
              mutationId,
              requestFingerprint,
              auth.enrollment.generation,
              inv.id,
              claimed.fencingToken,
              inv.claimGeneration,
              JSON.stringify({ invocationId: inv.id, claimGeneration: inv.claimGeneration }),
              now.toISOString(),
            );
          }

          return result;
        })();
      } catch (error) {
        return {
          ok: false,
          code: "claim_transaction_failed",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },

    renew(input: {
      principalRole?: string;
      authenticatedPrincipalId?: string;
      connectionContext?: ConnectionContext;
      requestedEnrollmentId?: string;
      invocationId: string;
      fencingToken: string;
      leaseMs?: number;
      now?: Date;
    }): { ok: true; invocation: ReviewerInvocation; leaseExpiresAt: string } | ClaimServiceError {
      const now = input.now ?? new Date();
      return deps.db.sqlite.transaction(() => {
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
          operation: "renew_claim",
          now,
        });
        if (!auth.ok) return auth;

        const renewed = invocations.renewClaim(
          input.invocationId,
          input.fencingToken,
          input.leaseMs,
          now,
          { enrollmentExpiresAt: auth.enrollment.expiresAt },
        );
        if (!renewed || !renewed.claimLeaseExpiresAt) {
          return {
            ok: false as const,
            code: "claim_renew_failed",
            message: "Claim cannot be renewed: invalid fencing token, expired lease, cumulative budget exhausted, or terminal invocation.",
          };
        }

        if (renewed.resourceKind === "review" && renewed.handoffId && deps.reviewRoutes) {
          const handoff = deps.reviewRoutes.getHandoffById(renewed.handoffId);
          if (!handoff || handoff.status !== "claimed") {
            throw new Error("Canonical review handoff claim is no longer active; cannot renew invocation lease.");
          }
          const ownerCtx = `enrollment:${auth.enrollment.id}`;
          if (handoff.claimedByPrincipalId !== auth.principalId || handoff.claimedByOwnerContextId !== ownerCtx) {
            throw new Error("Canonical review handoff claim is owned by a different reviewer.");
          }
          const nextMs = Math.max(1_000, Date.parse(renewed.claimLeaseExpiresAt) - now.getTime());
          deps.reviewRoutes.renewHandoffClaim({
            handoffId: handoff.id,
            expectedRevision: handoff.revision,
            principalId: auth.principalId,
            ownerContextId: ownerCtx,
            claimLeaseMs: nextMs,
          });
          deps.db.sqlite.prepare(`
            update review_handoffs set claim_expires_at = ? where id = ?
          `).run(renewed.claimLeaseExpiresAt, handoff.id);
        }

        return { ok: true as const, invocation: renewed, leaseExpiresAt: renewed.claimLeaseExpiresAt };
      })();
    },

    release(input: {
      principalRole?: string;
      authenticatedPrincipalId?: string;
      connectionContext?: ConnectionContext;
      requestedEnrollmentId?: string;
      invocationId: string;
      fencingToken: string;
      now?: Date;
    }): { ok: true; invocation: ReviewerInvocation } | ClaimServiceError {
      const now = input.now ?? new Date();
      return deps.db.sqlite.transaction(() => {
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
          operation: "release_claim",
          now,
        });
        if (!auth.ok) return auth;

        const released = invocations.releaseClaim(input.invocationId, input.fencingToken, now);
        if (!released) {
          return {
            ok: false as const,
            code: "claim_release_failed",
            message: "Claim cannot be released: invalid fencing token or invocation is not claimed.",
          };
        }

        if (released.resourceKind === "review" && released.handoffId && deps.reviewRoutes) {
          const handoff = deps.reviewRoutes.getHandoffById(released.handoffId);
          const ownerCtx = `enrollment:${auth.enrollment.id}`;
          if (
            handoff
            && handoff.status === "claimed"
            && handoff.claimedByPrincipalId === auth.principalId
            && handoff.claimedByOwnerContextId === ownerCtx
          ) {
            deps.reviewRoutes.markHandoffStatus({
              handoffId: handoff.id,
              expectedRevision: handoff.revision,
              nextStatus: "ready",
            });
          }
        }

        return { ok: true as const, invocation: released };
      })();
    },
  };
}
