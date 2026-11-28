/**
 * Durable ExternalReviewerEnrollment store & authorization evaluator (K-WAKE-001, K-WAKE-R2-003/004/005).
 *
 * Binds an authenticated external reviewer installation to explicit owner-granted
 * workspaces, durable project identities, routes, capabilities, invocation mode,
 * transport, and optional dedicated reviewer bearer credential.
 *
 * Security invariants:
 * - Missing authenticated connectorIdentity fails closed for connector-bound enrollments.
 * - Status transitions enforce generation compare-and-swap (CAS) and atomically fence
 *   active invocation claims + event subscriptions when authority is paused or revoked.
 * - Dedicated credentials are stored strictly as SHA-256 digests (`krv_<secret>`).
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  externalReviewerEnrollments,
  type ExternalReviewerEnrollmentRow,
} from "../db/schema.js";
import {
  ALL_REVIEWER_CAPABILITIES,
  DEFAULT_REVIEWER_CAPABILITIES,
  deriveInvocationMode,
  type ExternalReviewerEnrollment,
  type ReviewerCapability,
  type ReviewerContextPolicy,
  type ReviewerInvocationMode,
  type ReviewerTransport,
} from "./types.js";

const VALID_CAPABILITIES = new Set<string>(ALL_REVIEWER_CAPABILITIES);
export const EXTERNAL_REVIEWER_TOKEN_PREFIX = "krv_";
export const EXTERNAL_REVIEWER_EXCHANGE_PREFIX = "krvx_";
const CREDENTIAL_EXCHANGE_TTL_MS = 15 * 60_000;

export function hashEnrollmentCredential(token: string): string {
  return createHash("sha256").update(token.trim()).digest("hex");
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

function rowToEnrollment(row: ExternalReviewerEnrollmentRow): ExternalReviewerEnrollment {
  const allowedProjectIds = row.allowedProjectIdsJson ? parseStringArray(row.allowedProjectIdsJson) : undefined;
  const allowedRouteIds = row.allowedRouteIdsJson ? parseStringArray(row.allowedRouteIdsJson) : undefined;
  return {
    id: row.id,
    ownerPrincipalId: row.ownerPrincipalId,
    reviewerPrincipalId: row.reviewerPrincipalId,
    connectorIdentity: row.connectorIdentity,
    provider: row.provider,
    invocationMode: row.invocationMode as ReviewerInvocationMode,
    transport: row.transport as ReviewerTransport,
    contextPolicy: row.contextPolicy as ReviewerContextPolicy,
    allowedWorkspaceIds: parseStringArray(row.allowedWorkspaceIdsJson),
    ...(allowedProjectIds && allowedProjectIds.length > 0 ? { allowedProjectIds } : {}),
    ...(allowedRouteIds ? { allowedRouteIds } : {}),
    capabilities: parseStringArray(row.capabilitiesJson).filter((c): c is ReviewerCapability => VALID_CAPABILITIES.has(c)),
    credentialGeneration: row.credentialGeneration ?? 1,
    hasDedicatedCredential: Boolean(row.credentialHash),
    ...(row.transportConfigId ? { transportConfigId: row.transportConfigId } : {}),
    generation: row.generation,
    status: row.status,
    ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export interface CreateEnrollmentInput {
  id?: string;
  ownerPrincipalId: string;
  reviewerPrincipalId: string;
  connectorIdentity: string;
  provider: string;
  invocationMode?: ReviewerInvocationMode;
  transport?: ReviewerTransport;
  contextPolicy?: ReviewerContextPolicy;
  allowedWorkspaceIds: string[];
  allowedProjectIds?: string[];
  allowedRouteIds?: string[];
  capabilities?: ReviewerCapability[];
  transportConfigId?: string;
  issueCredential?: boolean;
  expiresAt?: string;
}

export type EnrollmentAuthzResult =
  | { ok: true; enrollment: ExternalReviewerEnrollment }
  | {
      ok: false;
      reason:
        | "enrollment_not_found"
        | "principal_mismatch"
        | "connector_mismatch"
        | "enrollment_paused"
        | "enrollment_revoked"
        | "enrollment_expired"
        | "generation_mismatch"
        | "workspace_forbidden"
        | "route_forbidden"
        | "capability_forbidden";
      message: string;
    };

export function enrollmentAllowsWorkspace(
  enrollment: Pick<ExternalReviewerEnrollment, "allowedWorkspaceIds" | "allowedProjectIds">,
  workspaceId: string,
  projectKeys?: readonly string[],
): boolean {
  if (enrollment.allowedWorkspaceIds.includes(workspaceId)) return true;
  if (projectKeys && projectKeys.length > 0 && enrollment.allowedProjectIds && enrollment.allowedProjectIds.length > 0) {
    for (const key of projectKeys) {
      if (enrollment.allowedProjectIds.includes(key)) return true;
    }
  }
  return false;
}

export class ExternalReviewerEnrollmentStore {
  constructor(private readonly db: DatabaseHandle) {}

  create(input: CreateEnrollmentInput): ExternalReviewerEnrollment {
    return this.createWithCredential(input).enrollment;
  }

  createWithCredential(input: CreateEnrollmentInput): {
    enrollment: ExternalReviewerEnrollment;
    credentialToken?: string;
  } {
    if (!input.ownerPrincipalId?.trim()) throw new Error("ownerPrincipalId is required.");
    if (!input.reviewerPrincipalId?.trim()) throw new Error("reviewerPrincipalId is required.");
    if (!input.connectorIdentity?.trim()) throw new Error("connectorIdentity is required.");
    if (!input.provider?.trim()) throw new Error("provider is required.");
    if (!Array.isArray(input.allowedWorkspaceIds) || input.allowedWorkspaceIds.length === 0) {
      throw new Error("External reviewer enrollment requires at least one explicit allowedWorkspaceId.");
    }
    if (input.expiresAt && !Number.isFinite(Date.parse(input.expiresAt))) {
      throw new Error("Invalid enrollment expiresAt timestamp.");
    }
    const transport: ReviewerTransport = input.transport ?? "scheduled_pull";
    const derivedMode = deriveInvocationMode(transport);
    if (input.invocationMode && input.invocationMode !== derivedMode) {
      throw new Error(
        `Contradictory enrollment configuration: transport "${transport}" requires invocationMode "${derivedMode}", not "${input.invocationMode}".`,
      );
    }
    const invocationMode: ReviewerInvocationMode = input.invocationMode ?? derivedMode;
    const contextPolicy: ReviewerContextPolicy = input.contextPolicy ?? "isolated_invocation";
    const requestedCaps = input.capabilities ?? [...DEFAULT_REVIEWER_CAPABILITIES];
    const invalidCaps = requestedCaps.filter((c) => !VALID_CAPABILITIES.has(c));
    if (invalidCaps.length > 0) {
      throw new Error(`Invalid reviewer capabilities: ${invalidCaps.join(", ")}.`);
    }
    const capabilities = [...new Set(requestedCaps)] as ReviewerCapability[];
    if (capabilities.length === 0) {
      throw new Error("External reviewer enrollment requires at least one valid capability.");
    }
    if (capabilities.includes("subscribe_events") && transport !== "mcp_events") {
      throw new Error(`Capability "subscribe_events" requires transport "mcp_events" (got "${transport}").`);
    }

    const now = new Date().toISOString();
    const id = input.id?.trim() || `enr_${randomUUID()}`;
    const workspaceIds = [...new Set(input.allowedWorkspaceIds.map((w) => w.trim()).filter(Boolean))];
    const projectIds = input.allowedProjectIds
      ? [...new Set(input.allowedProjectIds.map((p) => p.trim()).filter(Boolean))]
      : undefined;
    const routeIds = input.allowedRouteIds
      ? [...new Set(input.allowedRouteIds.map((r) => r.trim()).filter(Boolean))]
      : undefined;

    let credentialToken: string | undefined;
    let credentialHash: string | null = null;
    if (input.issueCredential) {
      credentialToken = `${EXTERNAL_REVIEWER_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
      credentialHash = hashEnrollmentCredential(credentialToken);
    }

    this.db.db.insert(externalReviewerEnrollments).values({
      id,
      ownerPrincipalId: input.ownerPrincipalId.trim(),
      reviewerPrincipalId: input.reviewerPrincipalId.trim(),
      connectorIdentity: input.connectorIdentity.trim(),
      provider: input.provider.trim().toLowerCase(),
      invocationMode,
      transport,
      contextPolicy,
      allowedWorkspaceIdsJson: JSON.stringify(workspaceIds),
      allowedProjectIdsJson: projectIds && projectIds.length > 0 ? JSON.stringify(projectIds) : null,
      allowedRouteIdsJson: routeIds ? JSON.stringify(routeIds) : null,
      capabilitiesJson: JSON.stringify(capabilities),
      credentialHash,
      credentialGeneration: 1,
      transportConfigId: input.transportConfigId?.trim() || null,
      generation: 1,
      status: "active",
      expiresAt: input.expiresAt ?? null,
      createdAt: now,
      updatedAt: now,
    }).run();

    return { enrollment: this.get(id)!, ...(credentialToken ? { credentialToken } : {}) };
  }

  get(id: string): ExternalReviewerEnrollment | undefined {
    const row = this.db.db.select().from(externalReviewerEnrollments)
      .where(eq(externalReviewerEnrollments.id, id))
      .get();
    return row ? rowToEnrollment(row) : undefined;
  }

  /** Authenticate a dedicated external reviewer bearer credential (`krv_...`). */
  authenticateCredential(token: string, now = new Date()): ExternalReviewerEnrollment | undefined {
    const trimmed = token.trim();
    if (!trimmed.startsWith(EXTERNAL_REVIEWER_TOKEN_PREFIX)) return undefined;
    const digest = hashEnrollmentCredential(trimmed);
    const row = this.db.db.select().from(externalReviewerEnrollments)
      .where(eq(externalReviewerEnrollments.credentialHash, digest))
      .get();
    if (!row) return undefined;
    const enrollment = rowToEnrollment(row);
    if (enrollment.status !== "active") return undefined;
    if (enrollment.expiresAt && now.getTime() >= Date.parse(enrollment.expiresAt)) return undefined;
    return enrollment;
  }

  rotateCredential(id: string, expectedGeneration?: number): {
    enrollment: ExternalReviewerEnrollment;
    credentialToken: string;
  } | undefined {
    return this.db.sqlite.transaction(() => {
      const existing = this.get(id);
      if (!existing || existing.status === "revoked") return undefined;
      if (expectedGeneration !== undefined && existing.generation !== expectedGeneration) {
        throw new Error(`Enrollment generation conflict: expected ${expectedGeneration}, found ${existing.generation}.`);
      }
      const now = new Date().toISOString();
      const credentialToken = `${EXTERNAL_REVIEWER_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
      const credentialHash = hashEnrollmentCredential(credentialToken);
      const res = this.db.sqlite.prepare(`
        update external_reviewer_enrollments
           set credential_hash = ?,
               credential_generation = credential_generation + 1,
               generation = generation + 1,
               updated_at = ?
         where id = ? and generation = ?
      `).run(credentialHash, now, id, existing.generation);
      if (res.changes !== 1) {
        throw new Error("Enrollment credential rotation compare-and-swap conflict.");
      }
      this.fenceAuthorityChangeInTx(id, now);
      return { enrollment: this.get(id)!, credentialToken };
    })();
  }

  /**
   * K-WAKE-R3-003: Issue a short-lived one-time out-of-band exchange handle
   * (`krvx_...`) so raw bearer credentials (`krv_...`) never appear in
   * model-visible MCP tool results.
   */
  issueCredentialExchange(id: string, expectedGeneration?: number, now = new Date()): {
    enrollment: ExternalReviewerEnrollment;
    exchangeHandle: string;
    expiresAt: string;
  } | undefined {
    return this.db.sqlite.transaction(() => {
      const existing = this.get(id);
      if (!existing || existing.status === "revoked") return undefined;
      if (expectedGeneration !== undefined && existing.generation !== expectedGeneration) {
        throw new Error(`Enrollment generation conflict: expected ${expectedGeneration}, found ${existing.generation}.`);
      }
      const nowIso = now.toISOString();
      const expiresAt = new Date(now.getTime() + CREDENTIAL_EXCHANGE_TTL_MS).toISOString();
      const exchangeHandle = `${EXTERNAL_REVIEWER_EXCHANGE_PREFIX}${randomBytes(24).toString("hex")}`;
      const exchangeHash = hashEnrollmentCredential(exchangeHandle);
      const res = this.db.sqlite.prepare(`
        update external_reviewer_enrollments
           set credential_exchange_hash = ?,
               credential_exchange_expires_at = ?,
               credential_exchange_consumed_at = null,
               updated_at = ?
         where id = ? and generation = ?
      `).run(exchangeHash, expiresAt, nowIso, id, existing.generation);
      if (res.changes !== 1) {
        throw new Error("Enrollment credential exchange issue conflict.");
      }
      return { enrollment: this.get(id)!, exchangeHandle, expiresAt };
    })();
  }

  /**
   * Redeem a short-lived one-time exchange handle out-of-band (CLI / host setup)
   * to obtain the dedicated `krv_...` bearer credential. Single-use, TTL-enforced,
   * bound to optional operator/enrollment authority (K-WAKE-R4-005), and
   * atomically fences prior claims on rotation.
   */
  redeemCredentialExchange(
    exchangeHandle: string,
    optsOrNow?: Date | {
      expectedOwnerPrincipalId?: string;
      expectedEnrollmentId?: string;
      now?: Date;
    },
  ): {
    ok: true;
    enrollment: ExternalReviewerEnrollment;
    credentialToken: string;
  } | { ok: false; code: string; message: string } {
    const opts = optsOrNow instanceof Date ? { now: optsOrNow } : (optsOrNow ?? {});
    const now = opts.now ?? new Date();
    const trimmed = exchangeHandle.trim();
    if (!trimmed.startsWith(EXTERNAL_REVIEWER_EXCHANGE_PREFIX)) {
      return { ok: false, code: "invalid_exchange_handle", message: "Invalid credential exchange handle format." };
    }
    const digest = hashEnrollmentCredential(trimmed);
    const nowIso = now.toISOString();
    return this.db.sqlite.transaction(() => {
      const row = this.db.sqlite.prepare(`
        select id, owner_principal_id as ownerPrincipalId, status, generation,
               credential_exchange_expires_at as expiresAt,
               credential_exchange_consumed_at as consumedAt
          from external_reviewer_enrollments
         where credential_exchange_hash = ?
         limit 1
      `).get(digest) as {
        id?: string;
        ownerPrincipalId?: string;
        status?: string;
        generation?: number;
        expiresAt?: string | null;
        consumedAt?: string | null;
      } | undefined;
      if (!row?.id) {
        return { ok: false as const, code: "exchange_not_found", message: "Unknown or invalid credential exchange handle." };
      }
      if (opts.expectedEnrollmentId && row.id !== opts.expectedEnrollmentId) {
        return { ok: false as const, code: "exchange_enrollment_mismatch", message: "Credential exchange handle does not belong to the specified enrollment." };
      }
      if (opts.expectedOwnerPrincipalId && row.ownerPrincipalId !== opts.expectedOwnerPrincipalId) {
        return { ok: false as const, code: "exchange_owner_mismatch", message: "Authenticated operator does not own the enrollment for this exchange handle." };
      }
      if (row.status !== "active") {
        return { ok: false as const, code: row.status === "revoked" ? "enrollment_revoked" : "enrollment_inactive", message: `Cannot redeem credential for ${row.status} enrollment.` };
      }
      if (row.consumedAt) {
        return { ok: false as const, code: "exchange_already_consumed", message: "Credential exchange handle has already been redeemed." };
      }
      if (row.expiresAt && now.getTime() >= Date.parse(row.expiresAt)) {
        return { ok: false as const, code: "exchange_expired", message: "Credential exchange handle has expired." };
      }
      const credentialToken = `${EXTERNAL_REVIEWER_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
      const credentialHash = hashEnrollmentCredential(credentialToken);
      const res = this.db.sqlite.prepare(`
        update external_reviewer_enrollments
           set credential_hash = ?,
               credential_generation = credential_generation + 1,
               credential_exchange_hash = null,
               credential_exchange_expires_at = null,
               credential_exchange_consumed_at = ?,
               generation = generation + 1,
               updated_at = ?
         where id = ? and generation = ? and credential_exchange_consumed_at is null
      `).run(credentialHash, nowIso, nowIso, row.id, row.generation);
      if (res.changes !== 1) {
        return { ok: false as const, code: "exchange_conflict", message: "Credential exchange redemption conflict." };
      }
      this.fenceAuthorityChangeInTx(row.id, nowIso);
      return { ok: true as const, enrollment: this.get(row.id)!, credentialToken };
    })();
  }

  listForOwner(ownerPrincipalId: string): ExternalReviewerEnrollment[] {
    return this.db.db.select().from(externalReviewerEnrollments)
      .where(eq(externalReviewerEnrollments.ownerPrincipalId, ownerPrincipalId))
      .all()
      .map(rowToEnrollment);
  }

  listActiveForReviewer(
    reviewerPrincipalId: string,
    connectorIdentity?: string,
    now = new Date(),
  ): ExternalReviewerEnrollment[] {
    const cond = connectorIdentity
      ? and(
          eq(externalReviewerEnrollments.reviewerPrincipalId, reviewerPrincipalId),
          eq(externalReviewerEnrollments.connectorIdentity, connectorIdentity),
          eq(externalReviewerEnrollments.status, "active"),
        )
      : and(
          eq(externalReviewerEnrollments.reviewerPrincipalId, reviewerPrincipalId),
          eq(externalReviewerEnrollments.status, "active"),
        );
    const nowMs = now.getTime();
    return this.db.db.select().from(externalReviewerEnrollments)
      .where(cond)
      .all()
      .map(rowToEnrollment)
      .filter((enrollment) => {
        if (!enrollment.expiresAt) return true;
        const expiration = Date.parse(enrollment.expiresAt);
        return Number.isFinite(expiration) && expiration > nowMs;
      });
  }

  /**
   * Atomically transition enrollment status with generation compare-and-swap (CAS).
   * Pausing or revoking an enrollment immediately fences its active invocation claims,
   * clears handoff claims owned by `enrollment:<id>`, and revokes/suspends its
   * event subscriptions in the SAME SQLite transaction.
   */
  setStatus(
    id: string,
    status: "active" | "paused" | "revoked",
    expectedGeneration?: number,
  ): ExternalReviewerEnrollment | undefined {
    return this.db.sqlite.transaction(() => {
      const existing = this.get(id);
      if (!existing) return undefined;
      if (expectedGeneration !== undefined && existing.generation !== expectedGeneration) {
        throw new Error(`Enrollment generation conflict: expected ${expectedGeneration}, found ${existing.generation}.`);
      }
      if (existing.status === "revoked" && status !== "revoked") {
        throw new Error(`Revoked enrollment ${id} cannot be reactivated; create a new enrollment.`);
      }
      const now = new Date().toISOString();
      const clearCred = status === "revoked";
      const res = this.db.sqlite.prepare(`
        update external_reviewer_enrollments
           set status = ?,
               credential_hash = case when ? then null else credential_hash end,
               generation = generation + 1,
               updated_at = ?
         where id = ? and generation = ?
      `).run(status, clearCred ? 1 : 0, now, id, existing.generation);
      if (res.changes !== 1) {
        throw new Error("Enrollment status update compare-and-swap conflict.");
      }
      if (status === "paused" || status === "revoked") {
        this.fenceAuthorityChangeInTx(id, now, status === "revoked");
      }
      return this.get(id);
    })();
  }

  private fenceAuthorityChangeInTx(enrollmentId: string, nowIso: string, revokeSubscriptions = false): void {
    // K-WAKE-R4-005: Invalidate any outstanding unredeemed credential exchange
    // handle whenever enrollment authority changes (pause, revoke, or rotation).
    this.db.sqlite.prepare(`
      update external_reviewer_enrollments
         set credential_exchange_hash = null,
             credential_exchange_expires_at = null
       where id = ?
         and credential_exchange_hash is not null
         and credential_exchange_consumed_at is null
    `).run(enrollmentId);

    // Release active invocation claims held by this enrollment so stale fencing tokens cannot settle.
    this.db.sqlite.prepare(`
      update reviewer_invocations
         set state = 'pending',
             claimed_by_principal_id = null,
             claimed_by_enrollment_id = null,
             claimed_enrollment_generation = null,
             claim_lease_expires_at = null,
             claim_fencing_token = null,
             claim_generation = claim_generation + 1,
             revision = revision + 1,
             updated_at = ?
       where claimed_by_enrollment_id = ?
         and state in ('picked_up', 'inspecting')
    `).run(nowIso, enrollmentId);

    // Also release underlying canonical handoff claims owned by this enrollment.
    const ownerCtx = `enrollment:${enrollmentId}`;
    this.db.sqlite.prepare(`
      update review_handoffs
         set status = 'ready',
             claimed_by_principal_id = null,
             claimed_by_owner_context_id = null,
             claimed_at = null,
             claim_expires_at = null,
             revision = revision + 1
       where claimed_by_owner_context_id = ?
         and status = 'claimed'
    `).run(ownerCtx);

    if (revokeSubscriptions) {
      this.db.sqlite.prepare(`
        update reviewer_event_subscriptions
           set status = 'revoked',
               updated_at = ?
         where enrollment_id = ?
           and status in ('pending_verification', 'active')
      `).run(nowIso, enrollmentId);
    }
  }

  revoke(id: string, expectedGeneration?: number): ExternalReviewerEnrollment | undefined {
    return this.setStatus(id, "revoked", expectedGeneration);
  }

  pause(id: string, expectedGeneration?: number): ExternalReviewerEnrollment | undefined {
    return this.setStatus(id, "paused", expectedGeneration);
  }

  resume(id: string, expectedGeneration?: number): ExternalReviewerEnrollment | undefined {
    return this.setStatus(id, "active", expectedGeneration);
  }

  authorize(input: {
    enrollmentId: string;
    authenticatedPrincipalId: string;
    connectorIdentity?: string;
    expectedGeneration?: number;
    workspaceId?: string;
    projectKeys?: readonly string[];
    routeId?: string;
    requiredCapability?: ReviewerCapability;
    now?: Date;
  }): EnrollmentAuthzResult {
    const enrollment = this.get(input.enrollmentId);
    if (!enrollment) {
      return { ok: false, reason: "enrollment_not_found", message: `Unknown external reviewer enrollment: ${input.enrollmentId}` };
    }
    if (!input.authenticatedPrincipalId?.trim() || enrollment.reviewerPrincipalId !== input.authenticatedPrincipalId.trim()) {
      return { ok: false, reason: "principal_mismatch", message: "Authenticated principal does not own this external reviewer enrollment." };
    }
    // K-WAKE-R2-004: Fail closed when connectorIdentity is missing or mismatched for connector-bound enrollments.
    const presentedConnector = input.connectorIdentity?.trim();
    if (!presentedConnector || enrollment.connectorIdentity !== presentedConnector) {
      return {
        ok: false,
        reason: "connector_mismatch",
        message: "Authenticated connector identity is missing or does not match this external reviewer enrollment.",
      };
    }
    if (enrollment.status === "paused") {
      return { ok: false, reason: "enrollment_paused", message: "External reviewer enrollment is paused." };
    }
    if (enrollment.status === "revoked") {
      return { ok: false, reason: "enrollment_revoked", message: "External reviewer enrollment has been revoked." };
    }
    if (input.expectedGeneration !== undefined && enrollment.generation !== input.expectedGeneration) {
      return {
        ok: false,
        reason: "generation_mismatch",
        message: `Enrollment generation changed (expected ${input.expectedGeneration}, current ${enrollment.generation}).`,
      };
    }
    const nowMs = (input.now ?? new Date()).getTime();
    if (enrollment.expiresAt && nowMs >= Date.parse(enrollment.expiresAt)) {
      return { ok: false, reason: "enrollment_expired", message: `External reviewer enrollment expired at ${enrollment.expiresAt}.` };
    }
    if (input.workspaceId && !enrollmentAllowsWorkspace(enrollment, input.workspaceId, input.projectKeys)) {
      return { ok: false, reason: "workspace_forbidden", message: `Workspace ${input.workspaceId} is outside this reviewer enrollment's allowed workspaces.` };
    }
    if (input.routeId && enrollment.allowedRouteIds && !enrollment.allowedRouteIds.includes(input.routeId)) {
      return { ok: false, reason: "route_forbidden", message: `Route ${input.routeId} is outside this reviewer enrollment's allowed routes.` };
    }
    if (input.requiredCapability && !enrollment.capabilities.includes(input.requiredCapability)) {
      return { ok: false, reason: "capability_forbidden", message: `Enrollment lacks required capability: ${input.requiredCapability}.` };
    }
    return { ok: true, enrollment };
  }
}
