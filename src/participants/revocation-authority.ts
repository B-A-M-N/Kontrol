/**
 * Participant Revocation, Graceful Drain & Active-Execution Fencing Authority
 * (F-007, F-024, Section 14).
 *
 * Separated from `enrollment-authority.ts` so enrollment/grant decisions remain
 * distinct from revocation, credential invalidation, draining, and active task
 * uncertainty fencing.
 */
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { participants } from "../db/schema.js";
import { verifyPersistedParticipantCredential } from "./credential-authority.js";
import type { createParticipantDirectory } from "./directory.js";
import {
  ParticipantError,
  type ParticipantEnrollmentStatus,
  type ParticipantRecord,
} from "./types.js";

export function createParticipantRevocationAuthority(
  database: DatabaseHandle,
  directory: ReturnType<typeof createParticipantDirectory>,
) {
  function leave(input: {
    participantId: string;
    credential?: string;
    trustedTransportAuthenticated?: boolean;
    reason?: string;
  }): ParticipantRecord {
    const existing = input.trustedTransportAuthenticated
      ? directory.getRow(input.participantId)
      : verifyPersistedParticipantCredential(database, {
          participantId: input.participantId,
          rawToken: input.credential,
        });
    if (!existing) {
      throw new ParticipantError(`Unknown participant: ${input.participantId}`, "not_found", 404);
    }
    const activeClaims = database.sqlite.prepare(
      "select work_session_id from participant_task_claims where participant_id = ? and status in ('claimed', 'executing', 'cancelling', 'uncertain')",
    ).all(input.participantId) as Array<{ work_session_id: string }>;
    const now = new Date().toISOString();
    const nextStatus: ParticipantEnrollmentStatus = activeClaims.length > 0 ? "draining" : "revoked";
    database.db.update(participants).set({
      enrollmentStatus: nextStatus,
      leaseExpiresAt: now,
      ...(nextStatus === "revoked"
        ? { credentialSha256: null, enrollmentExchangeHash: null, revokedAt: now }
        : {}),
      revokedReason: input.reason?.trim() || "Participant left orchestration",
      updatedAt: now,
    }).where(eq(participants.participantId, input.participantId)).run();
    return directory.get(input.participantId)!;
  }

  function revoke(participantId: string, reason?: string): ParticipantRecord {
    const existing = directory.getRow(participantId);
    if (!existing) {
      throw new ParticipantError(`Participant not found: ${participantId}`, "not_found", 404);
    }
    const now = new Date().toISOString();
    database.sqlite.transaction(() => {
      database.db.update(participants).set({
        enrollmentStatus: "revoked",
        credentialSha256: null,
        credentialGeneration: existing.credentialGeneration + 1,
        enrollmentExchangeHash: null,
        enrollmentExchangeExpiresAt: null,
        leaseExpiresAt: now,
        revokedAt: now,
        revokedReason: reason?.trim() || "Revoked by operator",
        updatedAt: now,
      }).where(eq(participants.participantId, participantId)).run();

      // F-007: Unclaimed (`assigned`) reservations never started execution and may
      // be safely released. Already-claimed/executing assignments CANNOT be assumed
      // stopped on revocation: fence them as `uncertain` (`uncertain_termination = 1`)
      // until termination is affirmatively confirmed!
      database.sqlite.prepare(`
        update participant_task_claims
           set status = 'released', lease_expires_at = ?, updated_at = ?
         where participant_id = ? and status = 'assigned'
      `).run(now, now, participantId);
      database.sqlite.prepare(`
        update participant_task_claims
           set status = 'uncertain', uncertain_termination = 1, lease_expires_at = ?, updated_at = ?
         where participant_id = ? and status in ('claimed', 'executing')
      `).run(now, now, participantId);
    })();
    return directory.get(participantId)!;
  }

  return { leave, revoke };
}
