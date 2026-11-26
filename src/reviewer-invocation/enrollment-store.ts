/**
 * Durable ExternalReviewerEnrollment store & authorization evaluator (K-WAKE-001).
 *
 * Binds an authenticated external reviewer installation to explicit owner-granted
 * workspaces, routes, capabilities, invocation mode, and transport. Possession
 * of enrollmentId, workspaceId, or submissionId alone never grants access.
 */
import { randomUUID } from "node:crypto";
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

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function rowToEnrollment(row: ExternalReviewerEnrollmentRow): ExternalReviewerEnrollment {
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
    ...(allowedRouteIds ? { allowedRouteIds } : {}),
    capabilities: parseStringArray(row.capabilitiesJson).filter((c): c is ReviewerCapability => VALID_CAPABILITIES.has(c)),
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
  allowedRouteIds?: string[];
  capabilities?: ReviewerCapability[];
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
        | "workspace_forbidden"
        | "route_forbidden"
        | "capability_forbidden";
      message: string;
    };

export class ExternalReviewerEnrollmentStore {
  constructor(private readonly db: DatabaseHandle) {}

  create(input: CreateEnrollmentInput): ExternalReviewerEnrollment {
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
    const invocationMode: ReviewerInvocationMode = input.invocationMode ?? deriveInvocationMode(transport);
    const contextPolicy: ReviewerContextPolicy = input.contextPolicy ?? "isolated_invocation";
    const capabilities = [...new Set(input.capabilities ?? DEFAULT_REVIEWER_CAPABILITIES)].filter((c) => VALID_CAPABILITIES.has(c));
    if (capabilities.length === 0) {
      throw new Error("External reviewer enrollment requires at least one valid capability.");
    }
    const now = new Date().toISOString();
    const id = input.id?.trim() || `enr_${randomUUID()}`;
    const workspaceIds = [...new Set(input.allowedWorkspaceIds.map((w) => w.trim()).filter(Boolean))];
    const routeIds = input.allowedRouteIds
      ? [...new Set(input.allowedRouteIds.map((r) => r.trim()).filter(Boolean))]
      : undefined;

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
      allowedRouteIdsJson: routeIds ? JSON.stringify(routeIds) : null,
      capabilitiesJson: JSON.stringify(capabilities),
      generation: 1,
      status: "active",
      expiresAt: input.expiresAt ?? null,
      createdAt: now,
      updatedAt: now,
    }).run();

    return this.get(id)!;
  }

  get(id: string): ExternalReviewerEnrollment | undefined {
    const row = this.db.db.select().from(externalReviewerEnrollments)
      .where(eq(externalReviewerEnrollments.id, id))
      .get();
    return row ? rowToEnrollment(row) : undefined;
  }

  listForOwner(ownerPrincipalId: string): ExternalReviewerEnrollment[] {
    return this.db.db.select().from(externalReviewerEnrollments)
      .where(eq(externalReviewerEnrollments.ownerPrincipalId, ownerPrincipalId))
      .all()
      .map(rowToEnrollment);
  }

  listActiveForReviewer(reviewerPrincipalId: string, connectorIdentity?: string): ExternalReviewerEnrollment[] {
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
    return this.db.db.select().from(externalReviewerEnrollments).where(cond).all().map(rowToEnrollment);
  }

  setStatus(id: string, status: "active" | "paused" | "revoked"): ExternalReviewerEnrollment | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    this.db.db.update(externalReviewerEnrollments)
      .set({
        status,
        generation: existing.generation + 1,
        updatedAt: now,
      })
      .where(eq(externalReviewerEnrollments.id, id))
      .run();
    return this.get(id);
  }

  revoke(id: string): ExternalReviewerEnrollment | undefined {
    return this.setStatus(id, "revoked");
  }

  pause(id: string): ExternalReviewerEnrollment | undefined {
    return this.setStatus(id, "paused");
  }

  authorize(input: {
    enrollmentId: string;
    authenticatedPrincipalId: string;
    connectorIdentity?: string;
    workspaceId?: string;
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
    if (input.connectorIdentity?.trim() && enrollment.connectorIdentity !== input.connectorIdentity.trim()) {
      return { ok: false, reason: "connector_mismatch", message: "Connector identity does not match this external reviewer enrollment." };
    }
    if (enrollment.status === "paused") {
      return { ok: false, reason: "enrollment_paused", message: "External reviewer enrollment is paused." };
    }
    if (enrollment.status === "revoked") {
      return { ok: false, reason: "enrollment_revoked", message: "External reviewer enrollment has been revoked." };
    }
    const nowMs = (input.now ?? new Date()).getTime();
    if (enrollment.expiresAt && nowMs >= Date.parse(enrollment.expiresAt)) {
      return { ok: false, reason: "enrollment_expired", message: `External reviewer enrollment expired at ${enrollment.expiresAt}.` };
    }
    if (input.workspaceId && !enrollment.allowedWorkspaceIds.includes(input.workspaceId)) {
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
