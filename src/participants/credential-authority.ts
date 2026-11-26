/**
 * Principal-bound, generation-fenced participant credential authority (F-005, F-020).
 *
 * Security invariants:
 * - Credentials are stored ONLY as domain-separated SHA-256 hashes bound to
 *   `(participantId, credentialGeneration, principalId)`.
 * - Operator enrollment approval and credential rotation issue ONLY a short-lived,
 *   single-use `enrollmentExchangeHandle` (hashed in SQLite) — reusable transport
 *   credentials are exchanged once over an authenticated out-of-band HTTP endpoint
 *   (`POST /participants/:participantId/exchange-credential`) and NEVER returned
 *   in model-visible MCP tool transcripts.
 * - Transport authentication resolves participant identity at HTTP ingress
 *   (`X-Kontrol-Participant-Id` + `X-Kontrol-Participant-Token` or
 *   `Authorization: Participant <id>:<token>`).
 * - Diagnostics, participant listings, and logs NEVER include raw credentials
 *   or raw exchange handles.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { participants, type ParticipantRow } from "../db/schema.js";
import { ParticipantError } from "./types.js";

const DOMAIN_PREFIX = "kontrol:participant-credential:v2:";
const EXCHANGE_DOMAIN_PREFIX = "kontrol:participant-exchange:v1:";
export const DEFAULT_EXCHANGE_TTL_MS = 5 * 60_000;

export interface IssuedParticipantCredential {
  token: string;
  tokenSha256: string;
  generation: number;
}

export interface IssuedEnrollmentExchangeHandle {
  handle: string;
  handleSha256: string;
  expiresAt: string;
}

export interface TransportParticipantCredentials {
  participantId: string;
  token: string;
}

export function hashParticipantCredential(input: {
  participantId: string;
  principalId: string;
  generation: number;
  rawToken: string;
}): string {
  return createHash("sha256")
    .update(`${DOMAIN_PREFIX}${input.participantId}:${input.principalId}:${input.generation}:${input.rawToken}`, "utf8")
    .digest("hex");
}

export function hashEnrollmentExchangeHandle(input: {
  participantId: string;
  principalId: string;
  generation: number;
  rawHandle: string;
}): string {
  return createHash("sha256")
    .update(`${EXCHANGE_DOMAIN_PREFIX}${input.participantId}:${input.principalId}:${input.generation}:${input.rawHandle}`, "utf8")
    .digest("hex");
}

/** Legacy v1 hash fallback so previously issued v1 test credentials can still be verified cleanly if needed. */
function hashLegacyV1(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function timingSafeHexMatch(expectedHex: string | null | undefined, actualHex: string): boolean {
  if (!expectedHex) return false;
  const a = Buffer.from(actualHex, "utf8");
  const b = Buffer.from(expectedHex, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function mintParticipantCredential(input: {
  participantId: string;
  principalId: string;
  nextGeneration: number;
}): IssuedParticipantCredential {
  const secret = randomBytes(24).toString("base64url");
  const token = `pcred_v2_${input.nextGeneration}_${secret}`;
  const tokenSha256 = hashParticipantCredential({
    participantId: input.participantId,
    principalId: input.principalId,
    generation: input.nextGeneration,
    rawToken: token,
  });
  return { token, tokenSha256, generation: input.nextGeneration };
}

export function mintEnrollmentExchangeHandle(input: {
  participantId: string;
  principalId: string;
  generation: number;
  ttlMs?: number;
}): IssuedEnrollmentExchangeHandle {
  const secret = randomBytes(24).toString("base64url");
  const handle = `pexch_v1_${input.generation}_${secret}`;
  const handleSha256 = hashEnrollmentExchangeHandle({
    participantId: input.participantId,
    principalId: input.principalId,
    generation: input.generation,
    rawHandle: handle,
  });
  const ttlMs = Math.max(10_000, Math.min(15 * 60_000, input.ttlMs ?? DEFAULT_EXCHANGE_TTL_MS));
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  return { handle, handleSha256, expiresAt };
}

/**
 * Detect whether the HTTP request carries ANY participant transport header
 * (complete or partial) so conflicting multi-auth requests fail closed (F-020).
 */
export function hasTransportParticipantHeaders(headers: {
  participantId?: string;
  participantToken?: string;
  authorization?: string;
}): boolean {
  if (headers.participantId?.trim() || headers.participantToken?.trim()) return true;
  const auth = headers.authorization?.trim();
  return Boolean(auth && /^Participant\s+/i.test(auth));
}

/**
 * Extract participant credentials from HTTP transport headers without exposing
 * them to tool arguments or model transcripts.
 */
export function extractTransportParticipantCredentials(headers: {
  participantId?: string;
  participantToken?: string;
  authorization?: string;
}): TransportParticipantCredentials | undefined {
  const idHeader = headers.participantId?.trim();
  const tokenHeader = headers.participantToken?.trim();
  if (idHeader && tokenHeader) {
    return { participantId: idHeader, token: tokenHeader };
  }
  const auth = headers.authorization?.trim();
  if (auth && /^Participant\s+/i.test(auth)) {
    const rest = auth.replace(/^Participant\s+/i, "").trim();
    const sep = rest.indexOf(":");
    if (sep > 0 && sep < rest.length - 1) {
      const participantId = rest.slice(0, sep).trim();
      const token = rest.slice(sep + 1).trim();
      if (participantId && token) return { participantId, token };
    }
  }
  return undefined;
}

/**
 * Atomically consume a one-time enrollment exchange handle and mint the
 * participant's transport credential ONCE (F-020). Rejects replayed, expired,
 * unknown, or revoked handles.
 */
export function consumeEnrollmentExchangeHandle(
  database: DatabaseHandle,
  input: {
    participantId: string;
    exchangeHandle: string;
    nowMs?: number;
  },
): {
  participantId: string;
  principalId: string;
  credentialGeneration: number;
  participantCredential: string;
} {
  const participantId = input.participantId.trim();
  const rawHandle = input.exchangeHandle.trim();
  if (!participantId || !rawHandle) {
    throw new ParticipantError("participantId and exchangeHandle are required.", "bad_request", 400);
  }
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return database.sqlite.transaction(() => {
    const row = database.db
      .select()
      .from(participants)
      .where(eq(participants.participantId, participantId))
      .get();
    if (!row) {
      throw new ParticipantError(`Unknown participant: ${participantId}`, "not_found", 404);
    }
    if (row.enrollmentStatus === "revoked") {
      throw new ParticipantError(`Participant ${participantId} has been revoked.`, "revoked", 403);
    }
    if (row.enrollmentStatus !== "approved") {
      throw new ParticipantError(
        `Participant ${participantId} is not approved (status=${row.enrollmentStatus}).`,
        "not_approved",
        403,
      );
    }
    if (row.enrollmentExchangeConsumedAt) {
      throw new ParticipantError(
        `Enrollment exchange handle for ${participantId} has already been consumed.`,
        "exchange_consumed",
        409,
      );
    }
    if (!row.enrollmentExchangeHash) {
      throw new ParticipantError(
        `No active enrollment exchange handle exists for ${participantId}.`,
        "invalid_credential",
        403,
      );
    }
    const expiresMs = row.enrollmentExchangeExpiresAt ? Date.parse(row.enrollmentExchangeExpiresAt) : NaN;
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      throw new ParticipantError(
        `Enrollment exchange handle for ${participantId} has expired.`,
        "exchange_expired",
        403,
      );
    }

    const expectedHash = hashEnrollmentExchangeHandle({
      participantId: row.participantId,
      principalId: row.principalId,
      generation: row.credentialGeneration,
      rawHandle,
    });
    if (!timingSafeHexMatch(row.enrollmentExchangeHash, expectedHash)) {
      throw new ParticipantError(
        `Invalid enrollment exchange handle for ${participantId}.`,
        "invalid_credential",
        403,
      );
    }

    const issued = mintParticipantCredential({
      participantId: row.participantId,
      principalId: row.principalId,
      nextGeneration: row.credentialGeneration,
    });
    const updated = database.sqlite.prepare(`
      update participants
         set credential_sha256 = ?,
             enrollment_exchange_hash = null,
             enrollment_exchange_consumed_at = ?,
             updated_at = ?
       where participant_id = ?
         and enrollment_status = 'approved'
         and enrollment_exchange_consumed_at is null
         and credential_generation = ?
    `).run(issued.tokenSha256, nowIso, nowIso, row.participantId, row.credentialGeneration);

    if (updated.changes !== 1) {
      throw new ParticipantError(
        `Enrollment exchange handle for ${participantId} was concurrently consumed or superseded.`,
        "exchange_consumed",
        409,
      );
    }

    return {
      participantId: row.participantId,
      principalId: row.principalId,
      credentialGeneration: issued.generation,
      participantCredential: issued.token,
    };
  })();
}

/**
 * Verify a presented participant credential against persisted generation,
 * principal binding, and revocation state.
 */
export function verifyPersistedParticipantCredential(
  database: DatabaseHandle,
  input: {
    participantId: string;
    rawToken: string | undefined;
    expectedPrincipalId?: string;
  },
): ParticipantRow {
  const row = database.db
    .select()
    .from(participants)
    .where(eq(participants.participantId, input.participantId))
    .get();
  if (!row) {
    throw new ParticipantError(`Unknown participant: ${input.participantId}`, "not_found", 404);
  }
  if (row.enrollmentStatus === "revoked") {
    throw new ParticipantError(`Participant ${input.participantId} has been revoked.`, "revoked", 403);
  }
  if (row.enrollmentStatus === "rejected" || row.enrollmentStatus === "pending") {
    throw new ParticipantError(
      `Participant ${input.participantId} is not approved (status=${row.enrollmentStatus}).`,
      "not_approved",
      403,
    );
  }
  if (input.expectedPrincipalId && row.principalId !== input.expectedPrincipalId) {
    throw new ParticipantError(
      `Participant ${input.participantId} is bound to another principal.`,
      "forbidden",
      403,
    );
  }
  if (!input.rawToken) {
    throw new ParticipantError(
      `Missing authenticated transport credential for participant ${input.participantId}.`,
      "invalid_credential",
      403,
    );
  }
  const v2Hash = hashParticipantCredential({
    participantId: row.participantId,
    principalId: row.principalId,
    generation: row.credentialGeneration,
    rawToken: input.rawToken,
  });
  const ok = timingSafeHexMatch(row.credentialSha256, v2Hash)
    || timingSafeHexMatch(row.credentialSha256, hashLegacyV1(input.rawToken));
  if (!ok) {
    throw new ParticipantError(
      `Invalid or stale credential for participant ${input.participantId}.`,
      "invalid_credential",
      403,
    );
  }
  return row;
}
