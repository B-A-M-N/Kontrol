/**
 * External Reviewer Route Resolution (K-WAKE-R2-001, K-WAKE-R3-004, K-WAKE-R3-024).
 *
 * Extracted from `effective-route-resolver.ts` so external invocation route
 * validation (enrollment ownership, workspace/project scope, capability
 * completeness, and active transport configuration) lives in a dedicated
 * authority module while keeping `effective-route-resolver.ts` within its
 * decomposition ratchet.
 */
import type { DatabaseHandle } from "../db/client.js";
import type { ReviewRoute, ReviewRoutePurpose } from "../review-handoff/route-store.js";
import type { WebUiProviderRegistry } from "../review-browser/provider-driver.js";
import {
  enrollmentAllowsWorkspace,
  ExternalReviewerEnrollmentStore,
} from "../reviewer-invocation/enrollment-store.js";
import {
  deriveInvocationMode,
  isExternalReviewerTransport,
  type ExternalReviewerTransport,
  type ReviewerContextPolicy,
  type ReviewerInvocationMode,
  type ReviewerTransport,
} from "../reviewer-invocation/types.js";
import { resolveDefaultMaxRounds } from "./defaults.js";
import { normalizeAndValidateReviewRouteSpec, type ReviewRouteSpec } from "./spec.js";

export interface ResolveExternalRouteInput {
  database?: DatabaseHandle;
  providers: Pick<WebUiProviderRegistry, "getCapabilities">;
  existingRoute?: ReviewRoute;
  workspaceSessionId?: string;
  ownerPrincipalId: string;
  ownerContextId: string;
  purpose: ReviewRoutePurpose;
  deliveryTransport?: string;
  reviewerTransport?: ReviewerTransport;
  invocationMode?: ReviewerInvocationMode;
  contextPolicy?: ReviewerContextPolicy;
  enrollmentId?: string;
  maxReviewRounds?: number;
}

export function evaluateExternalRouteEligibility(input: {
  database?: DatabaseHandle;
  routeId?: string;
  ownerPrincipalId: string;
  reviewerTransport: ExternalReviewerTransport;
  enrollmentId?: string;
  workspaceSessionId?: string;
  purpose: ReviewRoutePurpose;
  now?: Date;
}): { ok: true; enrollmentId: string } | { ok: false; code: string; message: string } {
  const enrollmentId = input.enrollmentId?.trim() || "";
  if (!enrollmentId) {
    return {
      ok: false,
      code: "external_enrollment_required",
      message: `External reviewer transport "${input.reviewerTransport}" requires an explicit enrollmentId.`,
    };
  }
  if (!input.database) return { ok: true, enrollmentId };
  const now = input.now ?? new Date();
  const enrollment = new ExternalReviewerEnrollmentStore(input.database).get(enrollmentId);
  if (!enrollment) {
    return { ok: false, code: "external_enrollment_not_found", message: `Unknown external reviewer enrollment "${enrollmentId}".` };
  }
  if (enrollment.status !== "active") {
    return { ok: false, code: "external_enrollment_inactive", message: `External reviewer enrollment "${enrollmentId}" is ${enrollment.status}.` };
  }
  if (enrollment.expiresAt && now.getTime() >= Date.parse(enrollment.expiresAt)) {
    return { ok: false, code: "external_enrollment_expired", message: `External reviewer enrollment "${enrollmentId}" expired at ${enrollment.expiresAt}.` };
  }
  if (enrollment.ownerPrincipalId !== input.ownerPrincipalId.trim()) {
    return {
      ok: false,
      code: "external_enrollment_owner_mismatch",
      message: `Enrollment "${enrollmentId}" is owned by "${enrollment.ownerPrincipalId}", not route owner "${input.ownerPrincipalId}".`,
    };
  }
  if (enrollment.transport !== input.reviewerTransport) {
    return {
      ok: false,
      code: "external_transport_mismatch",
      message: `Enrollment "${enrollmentId}" is bound to transport "${enrollment.transport}", not "${input.reviewerTransport}".`,
    };
  }
  if (input.workspaceSessionId) {
    const projectKeys: string[] = [];
    try {
      const wsRow = input.database.sqlite.prepare(
        "select project_id as projectId, root, source_root as sourceRoot from workspace_sessions where id = ? limit 1",
      ).get(input.workspaceSessionId) as { projectId?: string | null; root?: string | null; sourceRoot?: string | null } | undefined;
      if (wsRow?.projectId) projectKeys.push(`project:${wsRow.projectId}`);
      const canonicalRoot = wsRow?.sourceRoot || wsRow?.root;
      if (canonicalRoot) projectKeys.push(`root:${canonicalRoot}`);
    } catch { /* minimal fixture */ }
    if (!enrollmentAllowsWorkspace(enrollment, input.workspaceSessionId, projectKeys)) {
      return {
        ok: false,
        code: "external_enrollment_workspace_forbidden",
        message: `Enrollment "${enrollmentId}" is not authorized for workspace "${input.workspaceSessionId}".`,
      };
    }
  }
  const requiredCaps = input.purpose === "supervisor_transport"
    ? (["claim_review", "inspect_snapshot", "submit_supervisor_decision"] as const)
    : (["claim_review", "inspect_snapshot", "submit_verdict"] as const);
  for (const cap of requiredCaps) {
    if (!enrollment.capabilities.includes(cap)) {
      return {
        ok: false,
        code: "external_enrollment_capability_missing",
        message: `Enrollment "${enrollmentId}" lacks required "${cap}" capability for purpose "${input.purpose}".`,
      };
    }
  }
  if (input.reviewerTransport === "https_webhook" || input.reviewerTransport === "email_relay") {
    if (!enrollment.transportConfigId) {
      return {
        ok: false,
        code: "external_transport_config_missing",
        message: `External transport "${input.reviewerTransport}" requires an active registered transport configuration on enrollment "${enrollmentId}".`,
      };
    }
    const cfgRow = input.database.sqlite.prepare(
      "select status, kind, owner_principal_id as ownerPrincipalId from reviewer_transport_configs where id = ? limit 1",
    ).get(enrollment.transportConfigId) as { status?: string; kind?: string; ownerPrincipalId?: string } | undefined;
    if (!cfgRow || cfgRow.status !== "active" || cfgRow.kind !== input.reviewerTransport || cfgRow.ownerPrincipalId !== enrollment.ownerPrincipalId) {
      return {
        ok: false,
        code: "external_transport_config_invalid",
        message: `Transport configuration "${enrollment.transportConfigId}" is missing, disabled, mismatched, or owned by another principal.`,
      };
    }
  }
  return { ok: true, enrollmentId };
}

export function tryResolveExternalReviewRouteSpec(
  input: ResolveExternalRouteInput,
): { spec: ReviewRouteSpec; materializePausedPendingActivation: false } | undefined {
  const { existingRoute, purpose, providers } = input;
  const requestedExternalTransport: ExternalReviewerTransport | undefined =
    isExternalReviewerTransport(input.reviewerTransport)
      ? input.reviewerTransport
      : (!input.deliveryTransport && !input.reviewerTransport && existingRoute && isExternalReviewerTransport(existingRoute.reviewerTransport))
        ? existingRoute.reviewerTransport
        : undefined;

  if (!requestedExternalTransport) return undefined;

  const expectedInvocationMode = deriveInvocationMode(requestedExternalTransport);
  if (input.invocationMode && input.invocationMode !== expectedInvocationMode) {
    throw new Error(
      `external_invocation_mode_mismatch: transport "${requestedExternalTransport}" requires invocationMode "${expectedInvocationMode}", not "${input.invocationMode}".`,
    );
  }
  if (input.contextPolicy && input.contextPolicy !== "isolated_invocation") {
    throw new Error(
      `external_context_policy_unsupported: External reviewer routes require contextPolicy="isolated_invocation" (got "${input.contextPolicy}").`,
    );
  }
  const eligibility = evaluateExternalRouteEligibility({
    database: input.database,
    ownerPrincipalId: input.ownerPrincipalId,
    reviewerTransport: requestedExternalTransport,
    enrollmentId: input.enrollmentId?.trim() || existingRoute?.enrollmentId?.trim(),
    workspaceSessionId: input.workspaceSessionId,
    purpose,
  });
  if (!eligibility.ok) {
    throw new Error(`${eligibility.code}: ${eligibility.message}`);
  }
  const resolvedMaxRounds =
    input.maxReviewRounds
    ?? existingRoute?.maxReviewRounds
    ?? resolveDefaultMaxRounds(purpose);
  const spec = normalizeAndValidateReviewRouteSpec({
    transport: "external",
    reviewerTransport: requestedExternalTransport,
    invocationMode: expectedInvocationMode,
    contextPolicy: "isolated_invocation",
    enrollmentId: eligibility.enrollmentId,
    purpose,
    settlementMode: "reviewer_only",
    mode: "isolated_invocation",
    ownerPrincipalId: input.ownerPrincipalId,
    ownerContextId: input.ownerContextId,
    maxReviewRounds: resolvedMaxRounds,
  }, providers);
  return { spec, materializePausedPendingActivation: false };
}

export function validateExistingExternalRouteForDispatch(
  route: ReviewRoute,
  database?: DatabaseHandle,
): { ok: true } | { ok: false; code: string; message: string } {
  if (!isExternalReviewerTransport(route.reviewerTransport)) return { ok: true };
  let workspaceSessionId: string | undefined;
  if (database) {
    try {
      const ws = database.sqlite.prepare(
        "select workspace_session_id as workspaceSessionId from work_sessions where id = ? limit 1",
      ).get(route.workSessionId) as { workspaceSessionId?: string } | undefined;
      workspaceSessionId = ws?.workspaceSessionId;
    } catch { /* minimal fixture */ }
  }
  const eligibility = evaluateExternalRouteEligibility({
    database,
    routeId: route.id,
    ownerPrincipalId: route.ownerPrincipalId,
    reviewerTransport: route.reviewerTransport,
    enrollmentId: route.enrollmentId,
    workspaceSessionId,
    purpose: route.purpose ?? "review_loop",
  });
  return eligibility.ok ? { ok: true } : eligibility;
}
