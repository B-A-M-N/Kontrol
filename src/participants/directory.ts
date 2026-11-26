/**
 * Read-only participant directory and canonical record projection (R-003, F-003, F-006).
 */
import { desc, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { participants, type ParticipantRow } from "../db/schema.js";
import {
  computeEffectiveParticipantCapabilities,
  normalizeParticipantCapabilities,
} from "./capability-policy.js";
import type {
  AcpVerificationEvidence,
  ParticipantCapability,
  ParticipantEnrollmentStatus,
  ParticipantRecord,
  ParticipantTransportType,
} from "./types.js";
import {
  canParticipantAccessWorkspace,
  workspaceScopeFromPersisted,
} from "./workspace-authority.js";

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function parseEvidence(raw: string | null | undefined): AcpVerificationEvidence | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as AcpVerificationEvidence
      : undefined;
  } catch {
    return undefined;
  }
}

export function rowToParticipantRecord(
  row: ParticipantRow,
  options?: { nowMs?: number; currentTransportGeneration?: string },
): ParticipantRecord {
  const nowMs = options?.nowMs ?? Date.now();
  const advertisedCapabilities = normalizeParticipantCapabilities(parseJsonArray(row.advertisedCapabilitiesJson));
  const verifiedCapabilities = normalizeParticipantCapabilities(parseJsonArray(row.verifiedCapabilitiesJson));
  const grantedCapabilities = normalizeParticipantCapabilities(parseJsonArray(row.grantedCapabilitiesJson));
  const rawWorkspaceIds = parseJsonArray(row.allowedWorkspaceIdsJson);
  const workspaceScope = workspaceScopeFromPersisted(row.workspaceScopeKind, rawWorkspaceIds);
  const allowedWorkspaceIds = workspaceScope.kind === "selected" ? workspaceScope.workspaceIds : [];
  const status = row.enrollmentStatus as ParticipantEnrollmentStatus;
  const transportType = row.transportType as ParticipantTransportType;
  const leaseMs = row.leaseExpiresAt ? Date.parse(row.leaseExpiresAt) : NaN;
  const alive = status === "approved" && Number.isFinite(leaseMs) && leaseMs > nowMs;
  const evidence = parseEvidence(row.acpVerificationEvidenceJson);
  const effectiveCapabilities = computeEffectiveParticipantCapabilities({
    enrollmentStatus: status,
    grantedCapabilities,
    verifiedCapabilities,
    transportType,
    acpVerifiedAt: row.acpVerifiedAt ?? undefined,
    verificationGeneration: row.verificationGeneration ?? undefined,
    currentTransportGeneration: options?.currentTransportGeneration,
    verificationEvidence: evidence,
  });
  const dispatchable = alive && effectiveCapabilities.includes("task:execute");

  return {
    participantId: row.participantId,
    displayName: row.displayName,
    principalId: row.principalId,
    transportType,
    ...(row.acpAgentId ? { acpAgentId: row.acpAgentId } : {}),
    ...(row.peerId ? { peerId: row.peerId } : {}),
    enrollmentStatus: status,
    advertisedCapabilities,
    verifiedCapabilities,
    grantedCapabilities,
    effectiveCapabilities,
    workspaceScope,
    allowedWorkspaceIds,
    ...(row.acpVerifiedAt ? { acpVerifiedAt: row.acpVerifiedAt } : {}),
    ...(row.verificationGeneration ? { verificationGeneration: row.verificationGeneration } : {}),
    ...(row.verificationTransportIdentity ? { verificationTransportIdentity: row.verificationTransportIdentity } : {}),
    ...(evidence ? { acpVerificationEvidence: evidence } : {}),
    credentialGeneration: row.credentialGeneration,
    ...(row.lastHeartbeatAt ? { lastHeartbeatAt: row.lastHeartbeatAt } : {}),
    ...(row.leaseExpiresAt ? { leaseExpiresAt: row.leaseExpiresAt } : {}),
    alive,
    dispatchable,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.revokedAt ? { revokedAt: row.revokedAt } : {}),
    ...(row.revokedReason ? { revokedReason: row.revokedReason } : {}),
  };
}

export function createParticipantDirectory(
  database: DatabaseHandle,
  resolveCurrentGeneration?: (row: ParticipantRow) => string | undefined,
) {
  function getRow(participantId: string): ParticipantRow | undefined {
    return database.db
      .select()
      .from(participants)
      .where(eq(participants.participantId, participantId))
      .get();
  }

  function get(participantId: string): ParticipantRecord | undefined {
    const row = getRow(participantId);
    if (!row) return undefined;
    return rowToParticipantRecord(row, {
      currentTransportGeneration: resolveCurrentGeneration?.(row),
    });
  }

  function list(filter?: {
    enrollmentStatus?: ParticipantEnrollmentStatus;
    transportType?: ParticipantTransportType;
    capability?: ParticipantCapability;
    workspaceId?: string;
    onlyAlive?: boolean;
  }): ParticipantRecord[] {
    const nowMs = Date.now();
    return database.db
      .select()
      .from(participants)
      .orderBy(desc(participants.createdAt))
      .all()
      .map((row) => rowToParticipantRecord(row, {
        nowMs,
        currentTransportGeneration: resolveCurrentGeneration?.(row),
      }))
      .filter((record) => {
        if (filter?.enrollmentStatus && record.enrollmentStatus !== filter.enrollmentStatus) return false;
        if (filter?.transportType && record.transportType !== filter.transportType) return false;
        if (filter?.capability && !record.effectiveCapabilities.includes(filter.capability)) return false;
        if (filter?.workspaceId && !canParticipantAccessWorkspace(record.workspaceScope, filter.workspaceId, undefined, { allowOperatorDirectoryListing: true })) return false;
        if (filter?.onlyAlive && !record.alive) return false;
        return true;
      });
  }

  return { getRow, get, list };
}
