/**
 * Server-owned MCP submitting origin store & immutable submission-to-origin
 * provenance authority (P0-2).
 *
 * Security invariants:
 * - Resume secrets are NEVER stored in plaintext; only a salted SHA-256
 *   verifier is persisted and checked via timingSafeEqual.
 * - Bare sessionId, declared labels, provider/model strings, OAuth client
 *   names, or shared principals alone NEVER prove same-agent continuity.
 * - Takeover/transfer atomically rotates binding_generation and freezes/revokes
 *   the stale origin so late claims/submissions fail closed.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  mcpClientOrigins,
  originCredentialExchanges,
  originTransferInvitations,
  submissionOriginLinks,
  workSessions,
  type McpClientOriginRow,
  type OriginCredentialExchangeRow,
  type OriginTransferInvitationRow,
  type SubmissionOriginLinkRow,
} from "../db/schema.js";
import type {
  McpClientOrigin,
  McpOriginStatus,
  OriginCredentialExchange,
  OriginIdentityAssurance,
  OriginResumeMode,
  OriginTransferInvitation,
  OriginTransportCapabilities,
  RebindOriginMode,
  SubmissionOriginLink,
} from "./types.js";

export const ORIGIN_RESUME_TOKEN_PREFIX = "korig_";
export const ORIGIN_TRANSFER_TOKEN_PREFIX = "ktrf_";
export const ORIGIN_EXCHANGE_TOKEN_PREFIX = "kxch_";
const DEFAULT_TRANSFER_INVITATION_TTL_MS = 15 * 60_000;
const DEFAULT_CREDENTIAL_EXCHANGE_TTL_MS = 10 * 60_000;

function computeResumeVerifier(salt: string, secret: string): string {
  return createHash("sha256").update(`${salt}:${secret}`).digest("hex");
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseCapabilities(raw: string | null | undefined): OriginTransportCapabilities {
  if (!raw) return { connectedWait: true, resumablePull: false, verifiedWake: false };
  try {
    const parsed = JSON.parse(raw) as Partial<OriginTransportCapabilities>;
    return {
      connectedWait: parsed.connectedWait !== false,
      resumablePull: parsed.resumablePull === true,
      verifiedWake: parsed.verifiedWake === true,
    };
  } catch {
    return { connectedWait: true, resumablePull: false, verifiedWake: false };
  }
}

function rowToOrigin(row: McpClientOriginRow): McpClientOrigin {
  return {
    id: row.id,
    workspaceSessionId: row.workspaceSessionId,
    workSessionId: row.workSessionId,
    authenticatedPrincipalId: row.authenticatedPrincipalId,
    ownerContextId: row.ownerContextId ?? undefined,
    connectorInstanceId: row.connectorInstanceId ?? undefined,
    bindingGeneration: row.bindingGeneration,
    transportCapabilities: parseCapabilities(row.transportCapabilitiesJson),
    declaredHarness: row.declaredHarness ?? undefined,
    declaredProvider: row.declaredProvider ?? undefined,
    declaredModel: row.declaredModel ?? undefined,
    declaredAgentId: row.declaredAgentId ?? undefined,
    identityAssurance: (row.identityAssurance as OriginIdentityAssurance) ?? "unverified",
    status: (row.status as McpOriginStatus) ?? "active",
    rebindRequiredReason: row.rebindRequiredReason ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    revokedAt: row.revokedAt ?? undefined,
  };
}

function rowToLink(row: SubmissionOriginLinkRow): SubmissionOriginLink {
  return {
    submissionId: row.submissionId,
    workSessionId: row.workSessionId,
    originId: row.originId,
    bindingGeneration: row.bindingGeneration,
    reviewEpoch: row.reviewEpoch,
    snapshotKind: row.snapshotKind ?? undefined,
    snapshotRef: row.snapshotRef ?? undefined,
    diffSha256: row.diffSha256 ?? undefined,
    reportSha256: row.reportSha256 ?? undefined,
    authorLabel: row.authorLabel,
    identityAssurance: (row.identityAssurance as OriginIdentityAssurance) ?? "unverified",
    createdAt: row.createdAt,
  };
}

function rowToInvitation(row: OriginTransferInvitationRow): OriginTransferInvitation {
  return {
    id: row.id,
    workSessionId: row.workSessionId,
    workspaceSessionId: row.workspaceSessionId,
    fromOriginId: row.sourceOriginId,
    fromOriginGeneration: row.sourceOriginGeneration,
    targetPrincipalId: row.targetPrincipalId,
    createdByPrincipalId: row.createdByPrincipalId,
    reason: row.reason,
    status: row.status as OriginTransferInvitation["status"],
    acceptedOriginId: row.acceptedOriginId ?? undefined,
    acceptedOriginGeneration: row.acceptedOriginGeneration ?? undefined,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function rowToExchange(row: OriginCredentialExchangeRow): OriginCredentialExchange {
  return {
    id: row.id,
    originId: row.originId,
    workSessionId: row.workSessionId,
    targetGeneration: row.bindingGeneration,
    principalId: row.principalId,
    status: row.status as OriginCredentialExchange["status"],
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    redeemedAt: row.redeemedAt ?? undefined,
  };
}

export function formatSafeAuthorLabel(origin: Pick<
  McpClientOrigin,
  "id" | "authenticatedPrincipalId" | "declaredHarness" | "declaredModel" | "declaredAgentId" | "identityAssurance"
>): string {
  const shortRef = origin.id.slice(0, 14);
  const declared = [origin.declaredHarness, origin.declaredModel].filter(Boolean).join("/");
  if (declared) {
    return `${declared} (${shortRef})`;
  }
  if (origin.declaredAgentId) {
    return `${origin.declaredAgentId} (${shortRef})`;
  }
  return `mcp-origin (${shortRef})`;
}

export function supportedResumeModesForOrigin(
  origin: McpClientOrigin,
  opts?: { hasVerifiedWakeChannel?: boolean },
): OriginResumeMode[] {
  const modes: OriginResumeMode[] = [];
  if (origin.transportCapabilities.connectedWait) modes.push("connected_wait");
  if (
    origin.transportCapabilities.resumablePull
    && (origin.identityAssurance === "verified_instance" || origin.identityAssurance === "verified_credential")
  ) {
    modes.push("resumable_pull");
  }
  // Item F: NEVER advertise verified_wake solely from client-declared flags.
  // A server-verified wake channel registration is required.
  if (
    opts?.hasVerifiedWakeChannel === true
    && origin.transportCapabilities.verifiedWake
    && (origin.identityAssurance === "verified_instance" || origin.identityAssurance === "verified_credential")
  ) {
    modes.push("verified_wake");
  }
  return modes;
}

export interface CreateOriginInput {
  workspaceSessionId: string;
  workSessionId: string;
  authenticatedPrincipalId: string;
  ownerContextId?: string;
  connectorInstanceId?: string;
  issueResumeCredential?: boolean;
  transportCapabilities?: Partial<OriginTransportCapabilities>;
  declaredIdentity?: {
    harness?: string;
    provider?: string;
    model?: string;
    agentId?: string;
  };
}

export interface CreateOriginResult {
  origin: McpClientOrigin;
  /** One-time host-held resume secret. NEVER persist plaintext or echo in cards/prompts/events/receipts. */
  resumeToken?: string;
}

export interface PresentedOriginProof {
  authenticatedPrincipalId?: string;
  connectorInstanceId?: string;
  originId?: string;
  resumeToken?: string;
}

export type VerifyOriginProofResult =
  | {
      ok: true;
      origin: McpClientOrigin;
      verifiedVia: "connector_instance" | "resume_credential";
    }
  | {
      ok: false;
      code:
        | "origin_not_found"
        | "origin_principal_mismatch"
        | "origin_proof_required"
        | "origin_proof_invalid"
        | "origin_transferred"
        | "origin_revoked"
        | "reconnect_requires_rebind";
      message: string;
      origin?: McpClientOrigin;
    };

export function createMcpOriginStore(db: DatabaseHandle) {
  function createOrigin(input: CreateOriginInput): CreateOriginResult {
    const now = new Date().toISOString();
    const id = `orig_${randomUUID()}`;
    const hasUniqueConnector = Boolean(input.connectorInstanceId?.trim());
    const issueCred = input.issueResumeCredential !== false;
    let resumeToken: string | undefined;
    let resumeSecretHash: string | null = null;
    let resumeSecretSalt: string | null = null;
    if (issueCred) {
      resumeToken = `${ORIGIN_RESUME_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
      resumeSecretSalt = randomBytes(16).toString("hex");
      resumeSecretHash = computeResumeVerifier(resumeSecretSalt, resumeToken);
    }
    const identityAssurance: OriginIdentityAssurance = hasUniqueConnector
      ? "verified_instance"
      : resumeSecretHash
        ? "verified_credential"
        : (input.declaredIdentity?.harness || input.declaredIdentity?.model || input.declaredIdentity?.agentId)
          ? "declared_only"
          : "unverified";

    const capabilities: OriginTransportCapabilities = {
      connectedWait: input.transportCapabilities?.connectedWait !== false,
      resumablePull: input.transportCapabilities?.resumablePull ?? (hasUniqueConnector || Boolean(resumeSecretHash)),
      verifiedWake: input.transportCapabilities?.verifiedWake === true,
    };

    const status: McpOriginStatus = (hasUniqueConnector || Boolean(resumeSecretHash))
      ? "active"
      : "reconnect_requires_rebind";
    const rebindReason = status === "reconnect_requires_rebind"
      ? "No unique connector instance or host-held resume credential was established at admission."
      : null;

    db.db.insert(mcpClientOrigins).values({
      id,
      workspaceSessionId: input.workspaceSessionId,
      workSessionId: input.workSessionId,
      authenticatedPrincipalId: input.authenticatedPrincipalId,
      ownerContextId: input.ownerContextId ?? null,
      connectorInstanceId: input.connectorInstanceId?.trim() || null,
      resumeSecretHash,
      resumeSecretSalt,
      bindingGeneration: 1,
      transportCapabilitiesJson: JSON.stringify(capabilities),
      declaredHarness: input.declaredIdentity?.harness?.trim() || null,
      declaredProvider: input.declaredIdentity?.provider?.trim() || null,
      declaredModel: input.declaredIdentity?.model?.trim() || null,
      declaredAgentId: input.declaredIdentity?.agentId?.trim() || null,
      identityAssurance,
      status,
      rebindRequiredReason: rebindReason,
      createdAt: now,
      updatedAt: now,
      revokedAt: null,
    }).run();

    const row = db.db.select().from(mcpClientOrigins).where(eq(mcpClientOrigins.id, id)).get()!;
    return { origin: rowToOrigin(row), ...(resumeToken ? { resumeToken } : {}) };
  }

  function getOrigin(originId: string): McpClientOrigin | undefined {
    const row = db.db.select().from(mcpClientOrigins).where(eq(mcpClientOrigins.id, originId)).get();
    return row ? rowToOrigin(row) : undefined;
  }

  function getRawOrigin(originId: string): McpClientOriginRow | undefined {
    return db.db.select().from(mcpClientOrigins).where(eq(mcpClientOrigins.id, originId)).get();
  }

  function listOriginsForSession(workSessionId: string): McpClientOrigin[] {
    return db.db.select().from(mcpClientOrigins)
      .where(eq(mcpClientOrigins.workSessionId, workSessionId))
      .orderBy(desc(mcpClientOrigins.createdAt))
      .all()
      .map(rowToOrigin);
  }

  function getActiveOriginForSession(workSessionId: string): McpClientOrigin | undefined {
    const sessionRow = db.db.select({
      activeOriginId: workSessions.activeOriginId,
      authorOriginId: workSessions.authorOriginId,
    }).from(workSessions).where(eq(workSessions.id, workSessionId)).get();
    const targetId = sessionRow?.activeOriginId ?? sessionRow?.authorOriginId;
    if (!targetId) return undefined;
    return getOrigin(targetId);
  }

  /**
   * Verify that the caller proves exact same-agent continuity for `originId`.
   * Rejects shared-principal-only, bare sessionId, declared labels, or stale
   * transferred/revoked origins.
   */
  function verifyOriginProof(originId: string, proof: PresentedOriginProof): VerifyOriginProofResult {
    const row = getRawOrigin(originId);
    if (!row) {
      return {
        ok: false,
        code: "origin_not_found",
        message: `Origin ${originId} not found.`,
      };
    }
    const origin = rowToOrigin(row);
    if (!proof.authenticatedPrincipalId || proof.authenticatedPrincipalId !== row.authenticatedPrincipalId) {
      return {
        ok: false,
        code: "origin_principal_mismatch",
        message: `Authenticated principal does not match origin ${originId}.`,
        origin,
      };
    }
    if (row.status === "transferred") {
      return {
        ok: false,
        code: "origin_transferred",
        message: `Origin ${originId} has been transferred and no longer holds session authority.`,
        origin,
      };
    }
    if (row.status === "revoked") {
      return {
        ok: false,
        code: "origin_revoked",
        message: `Origin ${originId} has been revoked.`,
        origin,
      };
    }
    if (row.status === "reconnect_requires_rebind") {
      return {
        ok: false,
        code: "reconnect_requires_rebind",
        message: row.rebindRequiredReason
          ?? `Origin ${originId} requires owner rebind before resuming work.`,
        origin,
      };
    }

    // 1. Prefer verified unique connector instance match when bound AND presented.
    const presentedConnector = proof.connectorInstanceId?.trim();
    if (row.connectorInstanceId && presentedConnector) {
      if (timingSafeHexEqual(row.connectorInstanceId, presentedConnector)) {
        // If caller also supplied a resume token, validate it too (never ignore bad credentials).
        if (proof.resumeToken) {
          if (!row.resumeSecretHash || !row.resumeSecretSalt) {
            return { ok: false, code: "origin_proof_invalid", message: "Unexpected resume credential presented.", origin };
          }
          const expected = computeResumeVerifier(row.resumeSecretSalt, proof.resumeToken);
          if (!timingSafeHexEqual(row.resumeSecretHash, expected)) {
            return { ok: false, code: "origin_proof_invalid", message: "Invalid origin resume credential.", origin };
          }
        }
        return { ok: true, origin, verifiedVia: "connector_instance" };
      }
      // Different connector instance: only allow if valid host-held resume credential is presented.
      if (!proof.resumeToken) {
        return {
          ok: false,
          code: "origin_proof_invalid",
          message: `Connector instance does not match origin ${originId} and no valid resume credential was provided.`,
          origin,
        };
      }
    }

    // 2. Host-held resume credential verifier check (required whenever multiple
    // agents share a principal or a client reconnects across transport instances).
    if (proof.resumeToken) {
      if (!row.resumeSecretHash || !row.resumeSecretSalt) {
        return {
          ok: false,
          code: "reconnect_requires_rebind",
          message: `Origin ${originId} has no resume credential; owner rebind required.`,
          origin,
        };
      }
      const computed = computeResumeVerifier(row.resumeSecretSalt, proof.resumeToken);
      if (!timingSafeHexEqual(row.resumeSecretHash, computed)) {
        return {
          ok: false,
          code: "origin_proof_invalid",
          message: `Invalid resume credential for origin ${originId}.`,
          origin,
        };
      }
      return { ok: true, origin, verifiedVia: "resume_credential" };
    }

    // No durable instance proof presented -> fail closed!
    return {
      ok: false,
      code: row.connectorInstanceId || row.resumeSecretHash ? "origin_proof_required" : "reconnect_requires_rebind",
      message: row.connectorInstanceId || row.resumeSecretHash
        ? `Origin ${originId} requires exact connector instance or host-held resume credential proof.`
        : `reconnect_requires_rebind: Origin ${originId} lacks durable instance proof; owner intervention required.`,
      origin,
    };
  }

  /**
   * Owner-authorized rebind / takeover (Item D):
   * - Explicitly separates `refresh_credential` (preserves connector instance
   *   binding while rotating generation & resume secret) from
   *   `replace_instance` (clears/replaces old connector instance so the old
   *   instance immediately loses authority!).
   * - Atomically updates origin row, `work_sessions.active_origin_generation`,
   *   open `continuations.target_origin_generation`, open `origin_return_inbox`
   *   rows (releasing active claims with monotonic claimGeneration), and creates
   *   a one-time `origin_credential_exchanges` row — all inside ONE immediate
   *   SQLite transaction.
   */
  function rebindOrigin(input: {
    originId: string;
    expectedGeneration?: number;
    mode?: RebindOriginMode;
    newConnectorInstanceId?: string;
    reason?: string;
    createdByPrincipalId?: string;
    exchangeTtlMs?: number;
  }): {
    ok: true;
    origin: McpClientOrigin;
    resumeToken: string;
    exchangeId: string;
    exchangeToken: string;
    exchangeExpiresAt: string;
    mode: RebindOriginMode;
  } | { ok: false; code: string; message: string } {
    const mode: RebindOriginMode = input.mode ?? "refresh_credential";
    const tx = db.sqlite.transaction(() => {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const row = getRawOrigin(input.originId);
      if (!row) return { ok: false as const, code: "origin_not_found", message: `Origin ${input.originId} not found.` };
      if (row.status === "revoked" || row.status === "transferred") {
        return { ok: false as const, code: "origin_terminal", message: `Origin ${input.originId} is ${row.status} and cannot be rebound.` };
      }
      if (input.expectedGeneration !== undefined && row.bindingGeneration !== input.expectedGeneration) {
        return {
          ok: false as const,
          code: "generation_conflict",
          message: `Origin ${input.originId} generation mismatch (expected ${input.expectedGeneration}, current ${row.bindingGeneration}).`,
        };
      }
      const nextGen = row.bindingGeneration + 1;
      const resumeToken = `${ORIGIN_RESUME_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
      const salt = randomBytes(16).toString("hex");
      const hash = computeResumeVerifier(salt, resumeToken);
      const nextConnector = mode === "replace_instance"
        ? (input.newConnectorInstanceId?.trim() || null)
        : (input.newConnectorInstanceId?.trim() || row.connectorInstanceId || null);
      const nextAssurance: OriginIdentityAssurance = nextConnector ? "verified_instance" : "verified_credential";
      const caps = parseCapabilities(row.transportCapabilitiesJson);
      caps.resumablePull = true;

      const updated = db.db.update(mcpClientOrigins)
        .set({
          bindingGeneration: nextGen,
          connectorInstanceId: nextConnector,
          resumeSecretHash: hash,
          resumeSecretSalt: salt,
          identityAssurance: nextAssurance,
          transportCapabilitiesJson: JSON.stringify(caps),
          status: "active",
          rebindRequiredReason: null,
          updatedAt: now,
        })
        .where(and(
          eq(mcpClientOrigins.id, input.originId),
          eq(mcpClientOrigins.bindingGeneration, row.bindingGeneration),
        ))
        .run();
      if (updated.changes !== 1) {
        return { ok: false as const, code: "generation_conflict", message: "Concurrent origin generation update." };
      }
      // Update work_sessions.active_origin_generation if this origin is currently active.
      db.db.update(workSessions)
        .set({ activeOriginGeneration: nextGen, updatedAt: now })
        .where(and(
          eq(workSessions.id, row.workSessionId),
          eq(workSessions.activeOriginId, row.id),
        ))
        .run();

      // Atomically retarget open inbox deliveries & release any in-flight claims
      // while preserving monotonic claim_generation.
      db.sqlite.prepare(`
        update origin_return_inbox
           set destination_generation = ?,
               status = case when status in ('claimed', 'acknowledged') then 'available' else status end,
               claimed_by_origin_id = null,
               claim_expires_at = null,
               updated_at = ?
         where work_session_id = ?
           and destination_origin_id = ?
           and status in ('available', 'claimed', 'acknowledged')
      `).run(nextGen, now, row.workSessionId, row.id);

      // Atomically retarget open continuations for this origin and release
      // claimed continuations back to pending so the rebound client must re-claim.
      db.sqlite.prepare(`
        update continuations
           set target_origin_generation = ?,
               status = case when status = 'claimed' then 'pending' else status end,
               claim_owner = case when status = 'claimed' then null else claim_owner end,
               claimed_at = case when status = 'claimed' then null else claimed_at end,
               claim_expires_at = case when status = 'claimed' then null else claim_expires_at end
         where session_id = ?
           and target_origin_id = ?
           and status in ('pending', 'claimed')
      `).run(nextGen, row.workSessionId, row.id);

      // Revoke any prior pending exchanges for this origin, then issue a fresh
      // one-time host credential exchange handle so the client can redeem its
      // new secret directly over its own authenticated channel.
      db.sqlite.prepare(`
        update origin_credential_exchanges
           set status = 'revoked'
         where origin_id = ? and status = 'pending'
      `).run(row.id);

      const exchangeId = `oxch_${randomUUID()}`;
      const exchangeToken = `${ORIGIN_EXCHANGE_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
      const exchangeSalt = randomBytes(16).toString("hex");
      const exchangeHash = computeResumeVerifier(exchangeSalt, exchangeToken);
      const exchangeExpiresAt = new Date(nowMs + Math.max(30_000, input.exchangeTtlMs ?? DEFAULT_CREDENTIAL_EXCHANGE_TTL_MS)).toISOString();
      db.db.insert(originCredentialExchanges).values({
        id: exchangeId,
        originId: row.id,
        workSessionId: row.workSessionId,
        bindingGeneration: nextGen,
        principalId: row.authenticatedPrincipalId,
        exchangeSecretHash: exchangeHash,
        exchangeSecretSalt: exchangeSalt,
        status: "pending",
        expiresAt: exchangeExpiresAt,
        createdAt: now,
        redeemedAt: null,
      }).run();

      const fresh = getRawOrigin(input.originId)!;
      return {
        ok: true as const,
        origin: rowToOrigin(fresh),
        resumeToken,
        exchangeId,
        exchangeToken,
        exchangeExpiresAt,
        mode,
      };
    });
    return tx.immediate();
  }

  /**
   * One-time client host redemption of a rebind credential exchange handle
   * (Item D/F): validates the exchange token & principal match, rotates to a
   * fresh resume credential returned directly to the client host, and (for
   * `replace_instance`) binds the redeeming client's unique connector instance.
   */
  function redeemCredentialExchange(input: {
    exchangeId: string;
    exchangeToken: string;
    authenticatedPrincipalId: string;
    connectorInstanceId?: string;
  }): { ok: true; origin: McpClientOrigin; resumeToken: string; exchange: OriginCredentialExchange } | { ok: false; code: string; message: string } {
    const tx = db.sqlite.transaction(() => {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const exRow = db.db.select().from(originCredentialExchanges)
        .where(eq(originCredentialExchanges.id, input.exchangeId))
        .get();
      if (!exRow) {
        return { ok: false as const, code: "exchange_not_found", message: `Credential exchange ${input.exchangeId} not found.` };
      }
      if (exRow.status !== "pending") {
        return { ok: false as const, code: "exchange_already_used", message: `Credential exchange ${input.exchangeId} is ${exRow.status}.` };
      }
      if (Date.parse(exRow.expiresAt) <= nowMs) {
        db.db.update(originCredentialExchanges)
          .set({ status: "expired" })
          .where(eq(originCredentialExchanges.id, exRow.id))
          .run();
        return { ok: false as const, code: "exchange_expired", message: `Credential exchange ${input.exchangeId} has expired.` };
      }
      const computed = computeResumeVerifier(exRow.exchangeSecretSalt, input.exchangeToken);
      if (!timingSafeHexEqual(exRow.exchangeSecretHash, computed)) {
        return { ok: false as const, code: "exchange_token_invalid", message: "Invalid credential exchange token." };
      }
      const originRow = getRawOrigin(exRow.originId);
      if (!originRow || originRow.status !== "active") {
        return { ok: false as const, code: "origin_unavailable", message: `Origin ${exRow.originId} is missing or not active.` };
      }
      if (originRow.authenticatedPrincipalId !== input.authenticatedPrincipalId || exRow.principalId !== input.authenticatedPrincipalId) {
        return { ok: false as const, code: "origin_principal_mismatch", message: "Authenticated principal does not match target origin." };
      }
      if (originRow.bindingGeneration !== exRow.bindingGeneration) {
        return { ok: false as const, code: "generation_conflict", message: `Origin ${exRow.originId} generation advanced beyond exchange target.` };
      }
      const resumeToken = `${ORIGIN_RESUME_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
      const salt = randomBytes(16).toString("hex");
      const hash = computeResumeVerifier(salt, resumeToken);
      // If `replace_instance` cleared connectorInstanceId (or none was bound),
      // bind the redeeming transport's unique connectorInstanceId.
      const nextConnector = originRow.connectorInstanceId
        ? originRow.connectorInstanceId
        : (input.connectorInstanceId?.trim() || null);
      const nextAssurance: OriginIdentityAssurance = nextConnector ? "verified_instance" : "verified_credential";

      db.db.update(mcpClientOrigins)
        .set({
          connectorInstanceId: nextConnector,
          resumeSecretHash: hash,
          resumeSecretSalt: salt,
          identityAssurance: nextAssurance,
          updatedAt: nowIso,
        })
        .where(and(
          eq(mcpClientOrigins.id, originRow.id),
          eq(mcpClientOrigins.bindingGeneration, originRow.bindingGeneration),
        ))
        .run();

      const marked = db.db.update(originCredentialExchanges)
        .set({
          status: "redeemed",
          redeemedAt: nowIso,
        })
        .where(and(
          eq(originCredentialExchanges.id, exRow.id),
          eq(originCredentialExchanges.status, "pending"),
        ))
        .run();
      if (marked.changes !== 1) {
        throw new Error("Concurrent credential exchange redemption");
      }
      const freshOrigin = rowToOrigin(getRawOrigin(originRow.id)!);
      const freshEx = rowToExchange(
        db.db.select().from(originCredentialExchanges).where(eq(originCredentialExchanges.id, exRow.id)).get()!,
      );
      return { ok: true as const, origin: freshOrigin, resumeToken, exchange: freshEx };
    });
    return tx.immediate();
  }

  /**
   * Owner-issued transfer invitation (Item D): authorizes a fresh destination
   * MCP client B to join `workSessionId` by presenting the one-time
   * `invitationToken` via `accept_origin_transfer_invitation`.
   */
  function createTransferInvitation(input: {
    workSessionId: string;
    workspaceSessionId: string;
    fromOriginId: string;
    fromOriginGeneration: number;
    targetPrincipalId?: string;
    createdByPrincipalId: string;
    reason?: string;
    ttlMs?: number;
  }): { invitation: OriginTransferInvitation; invitationToken: string } {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const id = `otinv_${randomUUID()}`;
    const invitationToken = `${ORIGIN_TRANSFER_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
    const salt = randomBytes(16).toString("hex");
    const hash = computeResumeVerifier(salt, invitationToken);
    const expiresAt = new Date(nowMs + Math.max(30_000, input.ttlMs ?? DEFAULT_TRANSFER_INVITATION_TTL_MS)).toISOString();

    db.db.insert(originTransferInvitations).values({
      id,
      workSessionId: input.workSessionId,
      workspaceSessionId: input.workspaceSessionId,
      sourceOriginId: input.fromOriginId,
      sourceOriginGeneration: input.fromOriginGeneration,
      targetPrincipalId: input.targetPrincipalId?.trim() || "*",
      acceptanceSecretHash: hash,
      acceptanceSecretSalt: salt,
      acceptedOriginId: null,
      acceptedOriginGeneration: null,
      reason: input.reason?.trim() || "Owner-authorized transfer",
      status: "pending",
      expiresAt,
      createdByPrincipalId: input.createdByPrincipalId,
      createdAt: nowIso,
      updatedAt: nowIso,
    }).run();

    const row = db.db.select().from(originTransferInvitations).where(eq(originTransferInvitations.id, id)).get()!;
    return { invitation: rowToInvitation(row), invitationToken };
  }

  /**
   * Authenticated destination client B accepts an owner-issued transfer
   * invitation (Item D): atomically creates a verified destination origin row
   * bound to `workSessionId` + B's instance/credential and marks the invitation
   * `accepted`. Does NOT yet transfer session authority — the reviewer commits
   * the transfer atomically with `provide_review_feedback` (handoff.toOriginId).
   */
  function acceptTransferInvitation(input: {
    invitationId: string;
    invitationToken: string;
    authenticatedPrincipalId: string;
    ownerContextId?: string;
    connectorInstanceId?: string;
    declaredIdentity?: CreateOriginInput["declaredIdentity"];
  }): { ok: true; invitation: OriginTransferInvitation; origin: McpClientOrigin; resumeToken?: string } | { ok: false; code: string; message: string } {
    const tx = db.sqlite.transaction(() => {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const invRow = db.db.select().from(originTransferInvitations)
        .where(eq(originTransferInvitations.id, input.invitationId))
        .get();
      if (!invRow) {
        return { ok: false as const, code: "invitation_not_found", message: `Transfer invitation ${input.invitationId} not found.` };
      }
      if (invRow.status !== "pending") {
        return { ok: false as const, code: "invitation_not_pending", message: `Transfer invitation ${input.invitationId} is already ${invRow.status}.` };
      }
      if (Date.parse(invRow.expiresAt) <= nowMs) {
        db.db.update(originTransferInvitations)
          .set({ status: "expired", updatedAt: nowIso })
          .where(eq(originTransferInvitations.id, invRow.id))
          .run();
        return { ok: false as const, code: "invitation_expired", message: `Transfer invitation ${input.invitationId} has expired.` };
      }
      if (invRow.targetPrincipalId !== "*" && invRow.targetPrincipalId !== input.authenticatedPrincipalId) {
        return {
          ok: false as const,
          code: "invitation_principal_mismatch",
          message: `Transfer invitation ${input.invitationId} is restricted to principal ${invRow.targetPrincipalId}.`,
        };
      }
      const computed = computeResumeVerifier(invRow.acceptanceSecretSalt, input.invitationToken);
      if (!timingSafeHexEqual(invRow.acceptanceSecretHash, computed)) {
        return { ok: false as const, code: "invitation_token_invalid", message: "Invalid transfer invitation token." };
      }
      // Verify the source origin has not already moved or been revoked.
      const sourceRow = getRawOrigin(invRow.sourceOriginId);
      if (!sourceRow || sourceRow.status !== "active" || sourceRow.bindingGeneration !== invRow.sourceOriginGeneration) {
        return {
          ok: false as const,
          code: "source_origin_changed",
          message: `Source origin ${invRow.sourceOriginId} changed before invitation acceptance.`,
        };
      }
      const created = createOrigin({
        workspaceSessionId: invRow.workspaceSessionId,
        workSessionId: invRow.workSessionId,
        authenticatedPrincipalId: input.authenticatedPrincipalId,
        ownerContextId: input.ownerContextId,
        connectorInstanceId: input.connectorInstanceId,
        issueResumeCredential: true,
        transportCapabilities: { connectedWait: true, resumablePull: true, verifiedWake: false },
        declaredIdentity: input.declaredIdentity,
      });
      const updated = db.db.update(originTransferInvitations)
        .set({
          status: "accepted",
          acceptedOriginId: created.origin.id,
          acceptedOriginGeneration: created.origin.bindingGeneration,
          updatedAt: nowIso,
        })
        .where(and(
          eq(originTransferInvitations.id, invRow.id),
          eq(originTransferInvitations.status, "pending"),
        ))
        .run();
      if (updated.changes !== 1) {
        throw new Error("Concurrent transfer invitation acceptance");
      }
      const freshInv = rowToInvitation(
        db.db.select().from(originTransferInvitations).where(eq(originTransferInvitations.id, invRow.id)).get()!,
      );
      return { ok: true as const, invitation: freshInv, origin: created.origin, resumeToken: created.resumeToken };
    });
    return tx.immediate();
  }

  function getTransferInvitation(invitationId: string): OriginTransferInvitation | undefined {
    const row = db.db.select().from(originTransferInvitations)
      .where(eq(originTransferInvitations.id, invitationId))
      .get();
    return row ? rowToInvitation(row) : undefined;
  }

  function getAcceptedTransferInvitationForDestination(input: {
    workSessionId: string;
    fromOriginId: string;
    fromOriginGeneration: number;
    toOriginId: string;
    toOriginGeneration: number;
  }): OriginTransferInvitation | undefined {
    const row = db.db.select().from(originTransferInvitations)
      .where(and(
        eq(originTransferInvitations.workSessionId, input.workSessionId),
        eq(originTransferInvitations.sourceOriginId, input.fromOriginId),
        eq(originTransferInvitations.sourceOriginGeneration, input.fromOriginGeneration),
        eq(originTransferInvitations.acceptedOriginId, input.toOriginId),
        eq(originTransferInvitations.acceptedOriginGeneration, input.toOriginGeneration),
        eq(originTransferInvitations.status, "accepted"),
      ))
      .get();
    if (!row) return undefined;
    if (Date.parse(row.expiresAt) <= Date.now()) return undefined;
    return rowToInvitation(row);
  }

  function listAcceptedTransferInvitationsForSession(input: {
    workSessionId: string;
    sourceOriginId: string;
    sourceOriginGeneration: number;
    nowMs?: number;
  }): Array<{
    invitationId: string;
    destinationOriginId: string;
    destinationOriginGeneration: number;
    destinationLabel: string;
    identityAssurance: OriginIdentityAssurance;
    expiresAt: string;
    reason: string;
  }> {
    const nowMs = input.nowMs ?? Date.now();
    const rows = db.db.select().from(originTransferInvitations)
      .where(and(
        eq(originTransferInvitations.workSessionId, input.workSessionId),
        eq(originTransferInvitations.sourceOriginId, input.sourceOriginId),
        eq(originTransferInvitations.sourceOriginGeneration, input.sourceOriginGeneration),
        eq(originTransferInvitations.status, "accepted"),
      ))
      .orderBy(desc(originTransferInvitations.updatedAt))
      .all();
    const out: Array<{
      invitationId: string;
      destinationOriginId: string;
      destinationOriginGeneration: number;
      destinationLabel: string;
      identityAssurance: OriginIdentityAssurance;
      expiresAt: string;
      reason: string;
    }> = [];
    for (const row of rows) {
      if (Date.parse(row.expiresAt) <= nowMs) continue;
      if (!row.acceptedOriginId || row.acceptedOriginGeneration === null) continue;
      const dest = getOrigin(row.acceptedOriginId);
      if (!dest || dest.status !== "active" || dest.bindingGeneration !== row.acceptedOriginGeneration) continue;
      if (dest.identityAssurance !== "verified_instance" && dest.identityAssurance !== "verified_credential") continue;
      out.push({
        invitationId: row.id,
        destinationOriginId: dest.id,
        destinationOriginGeneration: dest.bindingGeneration,
        destinationLabel: formatSafeAuthorLabel(dest),
        identityAssurance: dest.identityAssurance,
        expiresAt: row.expiresAt,
        reason: row.reason,
      });
    }
    return out;
  }

  /**
   * Strictly validate the exact unexpired accepted invitation tuple inside the
   * commit transaction AND persist `committed_transfer_id` + `committed_at`
   * (Corrective Review 95884e88, Item 4).
   */
  function markTransferInvitationCommitted(input: {
    invitationId: string;
    transferId: string;
    workSessionId: string;
    fromOriginId: string;
    fromOriginGeneration: number;
    toOriginId: string;
    toOriginGeneration: number;
  }): boolean {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const row = db.db.select().from(originTransferInvitations)
      .where(and(
        eq(originTransferInvitations.id, input.invitationId),
        eq(originTransferInvitations.workSessionId, input.workSessionId),
        eq(originTransferInvitations.sourceOriginId, input.fromOriginId),
        eq(originTransferInvitations.sourceOriginGeneration, input.fromOriginGeneration),
        eq(originTransferInvitations.acceptedOriginId, input.toOriginId),
        eq(originTransferInvitations.acceptedOriginGeneration, input.toOriginGeneration),
        eq(originTransferInvitations.status, "accepted"),
      ))
      .get();
    if (!row) return false;
    if (Date.parse(row.expiresAt) <= nowMs) {
      db.db.update(originTransferInvitations)
        .set({ status: "expired", updatedAt: nowIso })
        .where(and(eq(originTransferInvitations.id, row.id), eq(originTransferInvitations.status, "accepted")))
        .run();
      return false;
    }
    const res = db.db.update(originTransferInvitations)
      .set({
        status: "committed",
        committedTransferId: input.transferId,
        committedAt: nowIso,
        updatedAt: nowIso,
      })
      .where(and(
        eq(originTransferInvitations.id, input.invitationId),
        eq(originTransferInvitations.workSessionId, input.workSessionId),
        eq(originTransferInvitations.sourceOriginId, input.fromOriginId),
        eq(originTransferInvitations.sourceOriginGeneration, input.fromOriginGeneration),
        eq(originTransferInvitations.acceptedOriginId, input.toOriginId),
        eq(originTransferInvitations.acceptedOriginGeneration, input.toOriginGeneration),
        eq(originTransferInvitations.status, "accepted"),
      ))
      .run();
    return res.changes === 1;
  }

  function markOriginStatus(input: {
    originId: string;
    expectedGeneration?: number;
    status: McpOriginStatus;
    reason?: string;
  }): boolean {
    const now = new Date().toISOString();
    const predicates = [eq(mcpClientOrigins.id, input.originId)];
    if (input.expectedGeneration !== undefined) {
      predicates.push(eq(mcpClientOrigins.bindingGeneration, input.expectedGeneration));
    }
    const updated = db.db.update(mcpClientOrigins)
      .set({
        status: input.status,
        rebindRequiredReason: input.status === "reconnect_requires_rebind" ? (input.reason ?? "Owner rebind required") : null,
        revokedAt: input.status === "revoked" ? now : null,
        updatedAt: now,
      })
      .where(and(...predicates))
      .run();
    return updated.changes > 0;
  }

  function recordSubmissionOriginLink(input: {
    submissionId: string;
    workSessionId: string;
    origin: McpClientOrigin;
    reviewEpoch: number;
    snapshotKind?: string;
    snapshotRef?: string;
    diffSha256?: string;
    reportSha256?: string;
  }): SubmissionOriginLink {
    const now = new Date().toISOString();
    const authorLabel = formatSafeAuthorLabel(input.origin);
    db.db.insert(submissionOriginLinks).values({
      submissionId: input.submissionId,
      workSessionId: input.workSessionId,
      originId: input.origin.id,
      bindingGeneration: input.origin.bindingGeneration,
      reviewEpoch: input.reviewEpoch,
      snapshotKind: input.snapshotKind ?? null,
      snapshotRef: input.snapshotRef ?? null,
      diffSha256: input.diffSha256 ?? null,
      reportSha256: input.reportSha256 ?? null,
      authorLabel,
      identityAssurance: input.origin.identityAssurance,
      createdAt: now,
    }).run();
    return rowToLink(
      db.db.select().from(submissionOriginLinks).where(eq(submissionOriginLinks.submissionId, input.submissionId)).get()!,
    );
  }

  function getSubmissionOriginLink(submissionId: string): SubmissionOriginLink | undefined {
    const row = db.db.select().from(submissionOriginLinks)
      .where(eq(submissionOriginLinks.submissionId, submissionId))
      .get();
    return row ? rowToLink(row) : undefined;
  }

  function listSubmissionOriginLinks(workSessionId: string): SubmissionOriginLink[] {
    return db.db.select().from(submissionOriginLinks)
      .where(eq(submissionOriginLinks.workSessionId, workSessionId))
      .orderBy(desc(submissionOriginLinks.reviewEpoch))
      .all()
      .map(rowToLink);
  }

  return {
    createOrigin,
    getOrigin,
    listOriginsForSession,
    getActiveOriginForSession,
    verifyOriginProof,
    rebindOrigin,
    redeemCredentialExchange,
    createTransferInvitation,
    acceptTransferInvitation,
    getTransferInvitation,
    getAcceptedTransferInvitationForDestination,
    listAcceptedTransferInvitationsForSession,
    markTransferInvitationCommitted,
    markOriginStatus,
    recordSubmissionOriginLink,
    getSubmissionOriginLink,
    listSubmissionOriginLinks,
  };
}

export type McpOriginStore = ReturnType<typeof createMcpOriginStore>;
