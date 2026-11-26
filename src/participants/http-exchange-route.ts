/**
 * Out-of-Band Protected One-Time Participant Credential Exchange HTTP Route (F-020).
 *
 * Security invariants:
 * - Mounted at `POST /participants/:participantId/exchange-credential`.
 * - Sets `Cache-Control: no-store`.
 * - Enforces loopback or authenticated operator boundary so arbitrary unauthenticated
 *   network peers cannot brute-force exchange handles.
 * - Atomically consumes the single-use `enrollmentExchangeHandle` and returns the
 *   transport credential ONCE; any replay or expired handle fails closed (403/409).
 */
import type { Request, Response } from "express";
import type { ServerConfig } from "../config.js";
import type { DatabaseHandle } from "../db/client.js";
import type { EventStore } from "../event-log.js";
import { constantTimeStringEqual } from "../mcp/tool-logging.js";
import { consumeEnrollmentExchangeHandle } from "./credential-authority.js";
import { ParticipantError } from "./types.js";

function isLoopbackRemoteAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

export interface ParticipantExchangeRouteDeps {
  config: ServerConfig;
  db: DatabaseHandle;
  eventStore?: EventStore;
}

export function handleParticipantCredentialExchange(
  deps: ParticipantExchangeRouteDeps,
  req: Request,
  res: Response,
): void {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST").status(405).json({ ok: false, errorCode: "method_not_allowed", error: "POST required." });
    return;
  }

  const loopback = isLoopbackRemoteAddress(req.socket.remoteAddress);
  const verifiedOperator =
    constantTimeStringEqual(req.header("x-kontrol-reviewer-token"), deps.config.acpReviewerSecret)
    || (deps.config.authMode === "tunnel" && constantTimeStringEqual(req.header("x-kontrol-tunnel-reviewer"), deps.config.tunnelReviewerSecret))
    || Boolean(req.auth?.clientId);

  if (!loopback && !verifiedOperator) {
    res.status(403).json({
      ok: false,
      errorCode: "forbidden",
      error: "Participant credential exchange requires loopback transport or authenticated operator credentials.",
    });
    return;
  }

  const rawParticipantId = req.params?.participantId;
  const participantId = (Array.isArray(rawParticipantId) ? rawParticipantId[0] : rawParticipantId)?.trim() ?? "";
  const body = (req.body && typeof req.body === "object") ? req.body as Record<string, unknown> : {};
  const exchangeHandle = typeof body.exchangeHandle === "string"
    ? body.exchangeHandle.trim()
    : typeof body.enrollmentExchangeHandle === "string"
      ? body.enrollmentExchangeHandle.trim()
      : "";

  if (!participantId || !exchangeHandle) {
    res.status(400).json({
      ok: false,
      errorCode: "bad_request",
      error: "participantId path parameter and JSON body { exchangeHandle } are required.",
    });
    return;
  }

  try {
    const issued = consumeEnrollmentExchangeHandle(deps.db, {
      participantId,
      exchangeHandle,
    });
    deps.eventStore?.appendEvent({
      type: "participant.credential.exchanged",
      sessionId: issued.participantId,
      payload: {
        participantId: issued.participantId,
        credentialGeneration: issued.credentialGeneration,
      },
    });
    res.status(200).json({
      ok: true,
      participantId: issued.participantId,
      credentialGeneration: issued.credentialGeneration,
      participantCredential: issued.participantCredential,
      headers: {
        id: "X-Kontrol-Participant-Id",
        token: "X-Kontrol-Participant-Token",
      },
    });
  } catch (error) {
    if (error instanceof ParticipantError) {
      res.status(error.httpStatus).json({
        ok: false,
        errorCode: error.code,
        error: error.message,
      });
      return;
    }
    res.status(500).json({
      ok: false,
      errorCode: "server_error",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
