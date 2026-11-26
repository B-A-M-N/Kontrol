/**
 * Participant enrollment, capability-grant, credential-rotation, heartbeat,
 * drain, and revocation authority (R-003, F-003, F-005, F-007, F-020).
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { participants } from "../db/schema.js";
import { normalizeParticipantCapabilities } from "./capability-policy.js";
import {
  consumeEnrollmentExchangeHandle,
  mintEnrollmentExchangeHandle,
  verifyPersistedParticipantCredential,
} from "./credential-authority.js";
import { createParticipantDirectory } from "./directory.js";
import { createParticipantRevocationAuthority } from "./revocation-authority.js";
import {
  ParticipantError,
  type AcpVerificationEvidence,
  type EnrollmentExchangeIssuance,
  type ParticipantCapability,
  type ParticipantRecord,
  type ParticipantTransportType,
} from "./types.js";
import {
  normalizeParticipantWorkspaceScope,
  type WorkspaceScopeInput,
} from "./workspace-authority.js";

const DEFAULT_HEARTBEAT_TTL_SECONDS = 120;

export function createEnrollmentAuthority(
  database: DatabaseHandle,
  directory = createParticipantDirectory(database),
) {
  function requestEnrollment(input: {
    displayName: string;
    principalId: string;
    transportType: ParticipantTransportType;
    acpAgentId?: string;
    peerId?: string;
    advertisedCapabilities: readonly string[];
    requestedWorkspaceIds?: readonly string[];
    idempotencyKey?: string;
  }): ParticipantRecord {
    const displayName = input.displayName.trim();
    const principalId = input.principalId.trim();
    if (!displayName || displayName.length > 120) {
      throw new ParticipantError("displayName must be 1-120 characters.", "bad_request", 400);
    }
    if (!principalId) {
      throw new ParticipantError("Authenticated principalId is required for enrollment.", "forbidden", 403);
    }
    const advertised = normalizeParticipantCapabilities(input.advertisedCapabilities);
    if (advertised.length === 0) {
      throw new ParticipantError("At least one valid canonical participant capability must be advertised.", "bad_request", 400);
    }
    if (input.transportType === "local_acp" && !input.acpAgentId?.trim()) {
      throw new ParticipantError("local_acp enrollment requires a registered acpAgentId.", "bad_request", 400);
    }
    if (input.transportType === "remote_peer" && !input.peerId?.trim()) {
      throw new ParticipantError("remote_peer enrollment requires a configured peerId.", "bad_request", 400);
    }

    const idemKey = input.idempotencyKey?.trim() || undefined;
    if (idemKey) {
      const existing = database.db
        .select()
        .from(participants)
        .where(and(eq(participants.principalId, principalId), eq(participants.idempotencyKey, idemKey)))
        .get();
      if (existing) {
        if (existing.displayName !== displayName || existing.transportType !== input.transportType) {
          throw new ParticipantError(
            `Idempotency key ${idemKey} was already used for a different enrollment request.`,
            "conflict",
            409,
          );
        }
        return directory.get(existing.participantId)!;
      }
    }

    const now = new Date().toISOString();
    const participantId = `part_${randomUUID()}`;
    database.db.insert(participants).values({
      participantId,
      displayName,
      principalId,
      transportType: input.transportType,
      acpAgentId: input.acpAgentId?.trim() || null,
      peerId: input.peerId?.trim() || null,
      enrollmentStatus: "pending",
      advertisedCapabilitiesJson: JSON.stringify(advertised),
      verifiedCapabilitiesJson: "[]",
      grantedCapabilitiesJson: "[]",
      // Least privilege: enrollment requests ALWAYS start with scope=none.
      workspaceScopeKind: "none",
      allowedWorkspaceIdsJson: "[]",
      acpVerifiedAt: null,
      acpVerificationEvidenceJson: null,
      verificationGeneration: null,
      verificationTransportIdentity: null,
      idempotencyKey: idemKey ?? null,
      credentialSha256: null,
      credentialGeneration: 1,
      enrollmentExchangeHash: null,
      enrollmentExchangeExpiresAt: null,
      enrollmentExchangeConsumedAt: null,
      lastHeartbeatAt: null,
      leaseExpiresAt: null,
      createdAt: now,
      updatedAt: now,
      revokedAt: null,
      revokedReason: null,
    }).run();

    return directory.get(participantId)!;
  }

  /**
   * Approve participant enrollment and issue a short-lived single-use
   * `EnrollmentExchangeIssuance` (F-020). Reusable transport credentials are
   * NEVER emitted by MCP tools; callers redeem `enrollmentExchangeHandle` ONCE
   * through `POST /participants/:participantId/exchange-credential`.
   */
  function approveEnrollment(input: {
    participantId: string;
    grantedCapabilities: readonly string[];
    workspaceScopeKind?: WorkspaceScopeInput["workspaceScopeKind"];
    allowedWorkspaceIds?: readonly string[];
    ttlSeconds?: number;
    exchangeTtlMs?: number;
  }): {
    participant: ParticipantRecord;
    exchange: EnrollmentExchangeIssuance;
  } {
    const existing = directory.getRow(input.participantId);
    if (!existing) {
      throw new ParticipantError(`Participant not found: ${input.participantId}`, "not_found", 404);
    }
    if (existing.enrollmentStatus === "revoked") {
      throw new ParticipantError(
        `Participant ${input.participantId} is revoked and cannot be re-approved; enroll a fresh identity.`,
        "revoked",
        403,
      );
    }
    const granted = normalizeParticipantCapabilities(input.grantedCapabilities);
    const scope = normalizeParticipantWorkspaceScope({
      workspaceScopeKind: input.workspaceScopeKind,
      allowedWorkspaceIds: input.allowedWorkspaceIds,
    });
    const nextGeneration = existing.credentialGeneration + 1;
    const exchangeHandle = mintEnrollmentExchangeHandle({
      participantId: existing.participantId,
      principalId: existing.principalId,
      generation: nextGeneration,
      ttlMs: input.exchangeTtlMs,
    });
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const ttl = Math.max(15, Math.min(3600, Math.floor(input.ttlSeconds ?? DEFAULT_HEARTBEAT_TTL_SECONDS)));
    const leaseExpiresAt = new Date(nowMs + ttl * 1000).toISOString();

    database.db.update(participants).set({
      enrollmentStatus: "approved",
      grantedCapabilitiesJson: JSON.stringify(granted),
      workspaceScopeKind: scope.kind,
      allowedWorkspaceIdsJson: JSON.stringify(scope.kind === "selected" ? scope.workspaceIds : []),
      // Invalidate any prior credential until the one-time exchange completes.
      credentialSha256: null,
      credentialGeneration: nextGeneration,
      enrollmentExchangeHash: exchangeHandle.handleSha256,
      enrollmentExchangeExpiresAt: exchangeHandle.expiresAt,
      enrollmentExchangeConsumedAt: null,
      lastHeartbeatAt: now,
      leaseExpiresAt,
      updatedAt: now,
    }).where(eq(participants.participantId, input.participantId)).run();

    const participant = directory.get(input.participantId)!;
    return {
      participant,
      exchange: {
        participantId: participant.participantId,
        credentialGeneration: nextGeneration,
        enrollmentExchangeHandle: exchangeHandle.handle,
        exchangeEndpoint: `/participants/${participant.participantId}/exchange-credential`,
        expiresAt: exchangeHandle.expiresAt,
      },
    };
  }

  /**
   * Rotate an approved participant's credential generation: immediately
   * invalidates the previous transport credential and issues a fresh one-time
   * exchange handle (F-019, F-020).
   */
  function rotateCredential(input: {
    participantId: string;
    exchangeTtlMs?: number;
  }): {
    participant: ParticipantRecord;
    exchange: EnrollmentExchangeIssuance;
  } {
    const existing = directory.getRow(input.participantId);
    if (!existing) {
      throw new ParticipantError(`Participant not found: ${input.participantId}`, "not_found", 404);
    }
    if (existing.enrollmentStatus !== "approved") {
      throw new ParticipantError(
        `Cannot rotate credential for ${existing.enrollmentStatus} participant ${input.participantId}.`,
        existing.enrollmentStatus === "revoked" ? "revoked" : "not_approved",
        403,
      );
    }
    const nextGeneration = existing.credentialGeneration + 1;
    const exchangeHandle = mintEnrollmentExchangeHandle({
      participantId: existing.participantId,
      principalId: existing.principalId,
      generation: nextGeneration,
      ttlMs: input.exchangeTtlMs,
    });
    const now = new Date().toISOString();
    database.db.update(participants).set({
      credentialSha256: null,
      credentialGeneration: nextGeneration,
      enrollmentExchangeHash: exchangeHandle.handleSha256,
      enrollmentExchangeExpiresAt: exchangeHandle.expiresAt,
      enrollmentExchangeConsumedAt: null,
      updatedAt: now,
    }).where(eq(participants.participantId, input.participantId)).run();

    const participant = directory.get(input.participantId)!;
    return {
      participant,
      exchange: {
        participantId: participant.participantId,
        credentialGeneration: nextGeneration,
        enrollmentExchangeHandle: exchangeHandle.handle,
        exchangeEndpoint: `/participants/${participant.participantId}/exchange-credential`,
        expiresAt: exchangeHandle.expiresAt,
      },
    };
  }

  function exchangeEnrollmentCredential(input: {
    participantId: string;
    exchangeHandle: string;
    nowMs?: number;
  }) {
    return consumeEnrollmentExchangeHandle(database, input);
  }

  function rejectEnrollment(participantId: string, reason?: string): ParticipantRecord {
    const existing = directory.getRow(participantId);
    if (!existing) throw new ParticipantError(`Participant not found: ${participantId}`, "not_found", 404);
    const now = new Date().toISOString();
    database.db.update(participants).set({
      enrollmentStatus: "rejected",
      credentialSha256: null,
      enrollmentExchangeHash: null,
      enrollmentExchangeExpiresAt: null,
      revokedReason: reason?.trim() || "Enrollment rejected by operator",
      updatedAt: now,
    }).where(eq(participants.participantId, participantId)).run();
    return directory.get(participantId)!;
  }

  function grantCapabilities(input: {
    participantId: string;
    grantedCapabilities: readonly string[];
    workspaceScopeKind?: WorkspaceScopeInput["workspaceScopeKind"];
    allowedWorkspaceIds?: readonly string[];
  }): ParticipantRecord {
    const existing = directory.getRow(input.participantId);
    if (!existing) throw new ParticipantError(`Participant not found: ${input.participantId}`, "not_found", 404);
    if (existing.enrollmentStatus === "revoked" || existing.enrollmentStatus === "rejected") {
      throw new ParticipantError(`Cannot grant capabilities to ${existing.enrollmentStatus} participant ${input.participantId}.`, "revoked", 403);
    }
    const granted = normalizeParticipantCapabilities(input.grantedCapabilities);
    const patch: Record<string, unknown> = {
      grantedCapabilitiesJson: JSON.stringify(granted),
      updatedAt: new Date().toISOString(),
    };
    if (input.workspaceScopeKind !== undefined || input.allowedWorkspaceIds !== undefined) {
      const scope = normalizeParticipantWorkspaceScope({
        workspaceScopeKind: input.workspaceScopeKind,
        allowedWorkspaceIds: input.allowedWorkspaceIds,
      });
      patch.workspaceScopeKind = scope.kind;
      patch.allowedWorkspaceIdsJson = JSON.stringify(scope.kind === "selected" ? scope.workspaceIds : []);
    }
    database.db.update(participants).set(patch).where(eq(participants.participantId, input.participantId)).run();
    return directory.get(input.participantId)!;
  }

  function recordVerification(input: {
    participantId: string;
    verifiedCapabilities: readonly ParticipantCapability[];
    evidence: AcpVerificationEvidence;
  }): ParticipantRecord {
    const existing = directory.getRow(input.participantId);
    if (!existing) throw new ParticipantError(`Participant not found: ${input.participantId}`, "not_found", 404);
    if (existing.enrollmentStatus === "revoked") {
      throw new ParticipantError(`Participant ${input.participantId} is revoked.`, "revoked", 403);
    }
    const verified = normalizeParticipantCapabilities(input.verifiedCapabilities);
    const now = new Date().toISOString();
    database.db.update(participants).set({
      verifiedCapabilitiesJson: JSON.stringify(verified),
      acpVerifiedAt: input.evidence.verifiedAt,
      verificationGeneration: input.evidence.verificationGeneration,
      verificationTransportIdentity: input.evidence.transportIdentity,
      acpVerificationEvidenceJson: JSON.stringify(input.evidence),
      updatedAt: now,
    }).where(eq(participants.participantId, input.participantId)).run();
    return directory.get(input.participantId)!;
  }

  function heartbeat(input: {
    participantId: string;
    credential?: string;
    trustedTransportAuthenticated?: boolean;
    ttlSeconds?: number;
  }): ParticipantRecord {
    const existing = input.trustedTransportAuthenticated
      ? directory.getRow(input.participantId)
      : verifyPersistedParticipantCredential(database, {
          participantId: input.participantId,
          rawToken: input.credential,
        });
    if (!existing) throw new ParticipantError(`Unknown participant: ${input.participantId}`, "not_found", 404);
    if (existing.enrollmentStatus === "revoked") {
      throw new ParticipantError(`Participant ${input.participantId} has been revoked.`, "revoked", 403);
    }
    if (existing.enrollmentStatus === "draining") {
      throw new ParticipantError(`Participant ${input.participantId} is draining and cannot renew active heartbeat.`, "conflict", 409);
    }
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const ttl = Math.max(15, Math.min(3600, Math.floor(input.ttlSeconds ?? DEFAULT_HEARTBEAT_TTL_SECONDS)));
    const leaseExpiresAt = new Date(nowMs + ttl * 1000).toISOString();
    database.db.update(participants).set({
      lastHeartbeatAt: now,
      leaseExpiresAt,
      updatedAt: now,
    }).where(eq(participants.participantId, input.participantId)).run();
    return directory.get(input.participantId)!;
  }

  const { leave, revoke } = createParticipantRevocationAuthority(database, directory);

  return {
    requestEnrollment,
    approveEnrollment,
    rotateCredential,
    exchangeEnrollmentCredential,
    rejectEnrollment,
    grantCapabilities,
    recordVerification,
    heartbeat,
    leave,
    revoke,
  };
}
