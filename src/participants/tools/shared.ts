/**
 * Shared helpers for federated participant MCP tool registration (R-003, F-005, F-017, F-020).
 */
import * as z from "zod/v4";
import type { BridgeConfig } from "../../bridge/context.js";
import type { ParticipantStore } from "../store.js";
import {
  PARTICIPANT_CAPABILITIES,
  PARTICIPANT_ENROLLMENT_STATUSES,
  PARTICIPANT_TRANSPORT_TYPES,
  ParticipantError,
  type ParticipantRecord,
} from "../types.js";

export const capabilityEnum = z.enum(PARTICIPANT_CAPABILITIES);
export const transportEnum = z.enum(PARTICIPANT_TRANSPORT_TYPES);
export const enrollmentStatusEnum = z.enum(PARTICIPANT_ENROLLMENT_STATUSES);
export const workspaceScopeKindEnum = z.enum(["none", "selected", "all_authorized"]);

export function participantErrorResponse(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof ParticipantError ? error.code : "server_error";
  return {
    content: [{ type: "text" as const, text: `${code}: ${message}` }],
    structuredContent: { ok: false, errorCode: code, error: message },
    isError: true as const,
  };
}

/**
 * Resolve the calling participant STRICTLY from the server-authenticated HTTP
 * transport context (F-005, F-017, F-020). Model-visible tool schemas NEVER
 * accept raw reusable participant credentials.
 *
 * Always reloads live participant state & credential generation from SQLite so
 * mid-connection revocation, rotation, or grant narrowing takes effect immediately.
 */
export function resolveCallerParticipant(
  config: BridgeConfig,
  store: ParticipantStore,
  input: { participantId?: string; allowDraining?: boolean } = {},
): {
  participantId: string;
  participant: ParticipantRecord;
  trustedTransportAuthenticated: true;
} {
  const authErr = config.connectionContext?.participantAuthError;
  if (authErr) {
    const code = authErr === "revoked"
      ? "revoked"
      : authErr === "conflicting_auth_headers"
        ? "conflicting_auth_headers"
        : "invalid_credential";
    throw new ParticipantError(`Transport participant authentication failed: ${authErr}`, code, 403);
  }
  const transportParticipant = config.connectionContext?.authenticatedParticipant;
  if (!transportParticipant) {
    throw new ParticipantError(
      "Participant identity requires authenticated participant transport headers (X-Kontrol-Participant-Id / X-Kontrol-Participant-Token or Authorization: Participant <id>:<token>).",
      "invalid_credential",
      403,
    );
  }
  if (input.participantId && input.participantId !== transportParticipant.participantId) {
    throw new ParticipantError(
      `Caller transport is authenticated as ${transportParticipant.participantId}, not ${input.participantId}.`,
      "forbidden",
      403,
    );
  }

  // F-017: Reload live status & credential generation from SQLite on every call.
  const live = store.get(transportParticipant.participantId);
  if (!live) {
    throw new ParticipantError(`Participant not found: ${transportParticipant.participantId}`, "not_found", 404);
  }
  if (live.enrollmentStatus === "revoked") {
    throw new ParticipantError(`Participant ${live.participantId} has been revoked.`, "revoked", 403);
  }
  if (live.enrollmentStatus !== "approved" && !(input.allowDraining && live.enrollmentStatus === "draining")) {
    throw new ParticipantError(
      `Participant ${live.participantId} is ${live.enrollmentStatus}, not approved.`,
      "not_approved",
      403,
    );
  }
  if (live.credentialGeneration !== transportParticipant.credentialGeneration) {
    throw new ParticipantError(
      `Participant ${live.participantId} credential generation changed; re-authenticate transport.`,
      "invalid_credential",
      403,
    );
  }
  return {
    participantId: live.participantId,
    participant: live,
    trustedTransportAuthenticated: true,
  };
}
