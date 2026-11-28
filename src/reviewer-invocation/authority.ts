/**
 * Single Canonical External Reviewer Invocation Authorization Service
 * (K-WAKE-R2-004, K-WAKE-R3-001, K-WAKE-R3-006, K-WAKE-R3-009, K-WAKE-R3-026).
 *
 * Security invariants:
 * - Requires a SERVER-AUTHENTICATED `externalEnrollmentId` on `connectionContext`;
 *   never falls back to untrusted tool-argument `requestedEnrollmentId`.
 * - Immediately denies any request carrying `reviewerContextDenialReason`.
 * - Fails closed when required route, claim generation, or lease deadline is missing.
 * - Provides separate `authorizeSettlementReceiptRead(...)` for idempotent replay
 *   and `authorizeInvocationGovernance(...)` for scoped operator recovery/listing.
 */
import type { DatabaseHandle } from "../db/client.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import { isVerifiedTrustedOperator } from "../participants/governance-authority.js";
import { createReviewRouteStore, type ReviewRoute, type ReviewRouteStore } from "../review-handoff/route-store.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import {
  ExternalReviewerEnrollmentStore,
  enrollmentAllowsWorkspace,
} from "./enrollment-store.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import type {
  ExternalReviewerEnrollment,
  InvocationSettlementReceipt,
  ReviewerCapability,
  ReviewerInvocation,
  ReviewerInvocationProtocol,
} from "./types.js";

export type InvocationOperationKind =
  | "claim"
  | "get_packet"
  | "read_snapshot"
  | "renew_claim"
  | "release_claim"
  | "report_blocker"
  | "submit_verdict"
  | "resolve_consultation"
  | "submit_supervisor_decision"
  | "acknowledge_approval_notice";

const REQUIRED_CAPABILITY_BY_OP: Record<InvocationOperationKind, ReviewerCapability> = {
  claim: "claim_review",
  get_packet: "inspect_snapshot",
  read_snapshot: "inspect_snapshot",
  renew_claim: "claim_review",
  release_claim: "claim_review",
  report_blocker: "claim_review",
  submit_verdict: "submit_verdict",
  resolve_consultation: "resolve_consultation",
  submit_supervisor_decision: "submit_supervisor_decision",
  acknowledge_approval_notice: "acknowledge_approval_notice",
};

const REQUIRED_PROTOCOL_BY_OP: Partial<Record<InvocationOperationKind, ReviewerInvocationProtocol>> = {
  submit_verdict: "kontrol.review-browser-prompt.v1",
  resolve_consultation: "kontrol.webui-agent-message.v1",
  submit_supervisor_decision: "kontrol.webui-supervisor-decision.v1",
  acknowledge_approval_notice: "kontrol.human-approval-notice.v1",
};

const REQUIRES_ACTIVE_CLAIM = new Set<InvocationOperationKind>([
  "get_packet",
  "read_snapshot",
  "renew_claim",
  "release_claim",
  "report_blocker",
  "submit_verdict",
  "resolve_consultation",
  "submit_supervisor_decision",
  "acknowledge_approval_notice",
]);

export interface AuthorizeInvocationOperationInput {
  db: DatabaseHandle;
  reviewRoutes?: ReviewRouteStore;
  workspaces?: WorkspaceRegistry;
  principalRole?: string;
  authenticatedPrincipalId?: string;
  connectionContext?: ConnectionContext;
  /** Optional tool-argument enrollmentId; MUST match server-authenticated enrollment when present. */
  requestedEnrollmentId?: string;
  invocationId?: string;
  fencingToken?: string;
  operation: InvocationOperationKind;
  now?: Date;
}

export type AuthorizeInvocationOperationResult =
  | {
      ok: true;
      principalId: string;
      connectorIdentity: string;
      enrollment: ExternalReviewerEnrollment;
      invocation?: ReviewerInvocation;
      route?: ReviewRoute;
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

export function resolveWorkspaceProjectKeys(workspaces: WorkspaceRegistry | undefined, workspaceId: string): string[] {
  if (!workspaces) return [];
  try {
    const ws = workspaces.getWorkspace(workspaceId);
    const keys: string[] = [];
    if (ws.projectId) keys.push(`project:${ws.projectId}`);
    const root = ws.sourceRoot ?? ws.root;
    if (root) keys.push(`root:${root}`);
    return keys;
  } catch {
    return [];
  }
}

export function authorizeReviewerInvocationOperation(
  input: AuthorizeInvocationOperationInput,
): AuthorizeInvocationOperationResult {
  const now = input.now ?? new Date();

  // K-WAKE-R3-001 / R3-002: Immediately deny any request with a transport-level denial reason.
  if (input.connectionContext?.reviewerContextDenialReason) {
    return {
      ok: false,
      code: input.connectionContext.reviewerContextDenialReason,
      message: `Request denied by ingress authority (${input.connectionContext.reviewerContextDenialReason}).`,
    };
  }

  const role = input.connectionContext?.authenticatedRole ?? input.principalRole;
  if (role !== "reviewer") {
    return {
      ok: false,
      code: "role_forbidden",
      message: `Forbidden: operation "${input.operation}" requires authenticated reviewer role (current: ${role ?? "unknown"}).`,
    };
  }
  const principalId = (input.connectionContext?.authenticatedPrincipalId ?? input.authenticatedPrincipalId)?.trim();
  if (!principalId) {
    return {
      ok: false,
      code: "unauthenticated",
      message: `Authenticated reviewer principal is required for "${input.operation}".`,
    };
  }
  const connectorIdentity = input.connectionContext?.connectorIdentity?.trim();
  if (!connectorIdentity) {
    return {
      ok: false,
      code: "connector_mismatch",
      message: "Authenticated connector identity is required for external reviewer invocation operations.",
    };
  }

  const enrollments = new ExternalReviewerEnrollmentStore(input.db);
  const serverEnrollmentId = input.connectionContext?.externalEnrollmentId?.trim();
  const requestedEnrollmentId = input.requestedEnrollmentId?.trim();
  const trustedOperator = isVerifiedTrustedOperator(input.connectionContext);

  // K-WAKE-R3-001 / K-WAKE-MI-002 / K-WAKE-MI-003:
  // - Restricted external reviewers and unverified contexts MUST use their
  //   server-authenticated `externalEnrollmentId` and CANNOT select another
  //   enrollment via tool arguments.
  // - Verified trusted operators (tunnel, reviewer token, or broad-scope OAuth)
  //   resolve enrollment eligibility at request time via canonical
  //   `listActiveForReviewer(principalId, connectorIdentity, now)`:
  //     * Explicit `requestedEnrollmentId`: allowed only when authorized for
  //       (principalId, connectorIdentity) — tool arg expresses selection, never
  //       authority; active-claim operations still enforce `claimedByEnrollmentId`.
  //     * Omitted `requestedEnrollmentId`: resolves unambiguously when 1 active
  //       unexpired enrollment exists; when >1 exist, stays pinned to an active
  //       session-bound enrollment or fails closed with `enrollment_selection_required`
  //       (never silently switching enrollments).
  let effectiveEnrollmentId: string | undefined;
  if (!trustedOperator) {
    if (!serverEnrollmentId) {
      return {
        ok: false,
        code: "external_enrollment_required",
        message: "An authenticated external reviewer installation is required (ordinary reviewers cannot impersonate an enrollment via tool arguments).",
      };
    }
    if (requestedEnrollmentId && requestedEnrollmentId !== serverEnrollmentId) {
      return {
        ok: false,
        code: "enrollment_mismatch",
        message: `Requested enrollmentId "${requestedEnrollmentId}" does not match server-authenticated enrollment "${serverEnrollmentId}".`,
      };
    }
    effectiveEnrollmentId = serverEnrollmentId;
  } else if (requestedEnrollmentId) {
    effectiveEnrollmentId = requestedEnrollmentId;
  } else {
    const active = enrollments.listActiveForReviewer(principalId, connectorIdentity, now);
    if (active.length === 1) {
      effectiveEnrollmentId = active[0]!.id;
    } else if (active.length > 1) {
      if (serverEnrollmentId && active.some((enr) => enr.id === serverEnrollmentId)) {
        effectiveEnrollmentId = serverEnrollmentId;
      } else {
        return {
          ok: false,
          code: "enrollment_selection_required",
          message: `Multiple active enrollments (${active.length}) match this reviewer; specify enrollmentId explicitly.`,
        };
      }
    } else if (serverEnrollmentId) {
      // Preserve canonical denial code (enrollment_revoked / enrollment_expired / enrollment_paused)
      // when a previously bound enrollment is no longer active.
      effectiveEnrollmentId = serverEnrollmentId;
    } else {
      return {
        ok: false,
        code: "external_enrollment_required",
        message: "No active external reviewer enrollment is authorized for this reviewer principal and connector.",
      };
    }
  }

  const authz = enrollments.authorize({
    enrollmentId: effectiveEnrollmentId,
    authenticatedPrincipalId: principalId,
    connectorIdentity,
    requiredCapability: REQUIRED_CAPABILITY_BY_OP[input.operation],
    now,
  });
  if (!authz.ok) {
    return { ok: false, code: authz.reason, message: authz.message };
  }
  const enrollment = authz.enrollment;

  if (input.operation === "claim" && !input.invocationId) {
    return { ok: true, principalId, connectorIdentity, enrollment };
  }

  if (!input.invocationId) {
    return { ok: false, code: "invocation_required", message: `Operation "${input.operation}" requires invocationId.` };
  }

  const invocations = new ReviewerInvocationStore(input.db);
  const invocation = invocations.get(input.invocationId);
  if (!invocation) {
    return { ok: false, code: "invocation_not_found", message: `Unknown invocation: ${input.invocationId}` };
  }

  // Workspace & route scope checks (with durable project identity support)
  const projectKeys = resolveWorkspaceProjectKeys(input.workspaces, invocation.workspaceSessionId);
  if (!enrollmentAllowsWorkspace(enrollment, invocation.workspaceSessionId, projectKeys)) {
    return {
      ok: false,
      code: "workspace_forbidden",
      message: `Invocation workspace "${invocation.workspaceSessionId}" is outside enrollment "${enrollment.id}" scope.`,
    };
  }
  if (enrollment.allowedRouteIds && !enrollment.allowedRouteIds.includes(invocation.routeId)) {
    return {
      ok: false,
      code: "route_forbidden",
      message: `Invocation route "${invocation.routeId}" is outside enrollment "${enrollment.id}" scope.`,
    };
  }
  // K-WAKE-R3-005: Unassigned invocations cannot be acquired by an external enrollment.
  if (!invocation.enrollmentId || invocation.enrollmentId !== enrollment.id) {
    return {
      ok: false,
      code: "enrollment_scope_mismatch",
      message: `Invocation ${invocation.id} is assigned to enrollment "${invocation.enrollmentId ?? "(none)"}", not "${enrollment.id}".`,
    };
  }

  // K-WAKE-R3-006, R4-009 & R4-010: Always validate against canonical live
  // `review_routes` (never skip when reviewRoutes dependency is omitted) for ALL protocols!
  const routeStore = input.reviewRoutes ?? createReviewRouteStore(input.db);
  const route = routeStore.getRouteBySession(invocation.workSessionId);
  if (!route) {
    return {
      ok: false,
      code: "route_not_found",
      message: `Canonical review route for work session "${invocation.workSessionId}" does not exist.`,
    };
  }
  if (route.id !== invocation.routeId) {
    return {
      ok: false,
      code: "route_mismatch",
      message: `Invocation routeId "${invocation.routeId}" does not match current route "${route.id}".`,
    };
  }
  if (route.routeEpoch !== invocation.routeEpoch) {
    return {
      ok: false,
      code: "route_epoch_stale",
      message: `Invocation route epoch ${invocation.routeEpoch} is stale (current route epoch is ${route.routeEpoch}).`,
    };
  }
  if (route.enrollmentId !== enrollment.id) {
    return {
      ok: false,
      code: "route_enrollment_mismatch",
      message: `Review route ${route.id} is assigned to enrollment "${route.enrollmentId ?? "(none)"}", not "${enrollment.id}".`,
    };
  }
  if (route.status !== "active" && input.operation !== "release_claim") {
    return {
      ok: false,
      code: "route_inactive",
      message: `Review route ${route.id} is ${route.status}, not active.`,
    };
  }

  // Protocol check for settlement operations
  const requiredProtocol = REQUIRED_PROTOCOL_BY_OP[input.operation];
  if (requiredProtocol && invocation.protocol !== requiredProtocol) {
    return {
      ok: false,
      code: "protocol_mismatch",
      message: `Operation "${input.operation}" requires protocol "${requiredProtocol}", but invocation ${invocation.id} has protocol "${invocation.protocol}".`,
    };
  }

  if (REQUIRES_ACTIVE_CLAIM.has(input.operation)) {
    if (!input.fencingToken?.trim()) {
      return {
        ok: false,
        code: "fencing_token_required",
        message: `Operation "${input.operation}" requires a valid claim fencingToken.`,
      };
    }
    if (invocation.state !== "picked_up" && invocation.state !== "inspecting") {
      return {
        ok: false,
        code: "invocation_not_claimed",
        message: `Operation "${input.operation}" requires an active claim (current state: ${invocation.state}).`,
      };
    }
    if (invocation.claimFencingToken !== input.fencingToken.trim()) {
      return {
        ok: false,
        code: "fencing_token_mismatch",
        message: "Claim fencing token does not match the active claim.",
      };
    }
    if (invocation.claimedByPrincipalId !== principalId) {
      return {
        ok: false,
        code: "claim_owner_mismatch",
        message: "Invocation claim is owned by a different reviewer principal.",
      };
    }
    if (invocation.claimedByEnrollmentId !== enrollment.id) {
      return {
        ok: false,
        code: "claim_enrollment_mismatch",
        message: "Invocation claim is owned by a different external reviewer enrollment.",
      };
    }
    // K-WAKE-R3-006: Fail closed when claimedEnrollmentGeneration or claimLeaseExpiresAt is missing!
    if (invocation.claimedEnrollmentGeneration === undefined) {
      return {
        ok: false,
        code: "claim_generation_missing",
        message: "Invocation claim is missing bound enrollment generation; reconciliation required.",
      };
    }
    if (invocation.claimedEnrollmentGeneration !== enrollment.generation) {
      return {
        ok: false,
        code: "enrollment_generation_stale",
        message: `Invocation claim was acquired under enrollment generation ${invocation.claimedEnrollmentGeneration}, but current generation is ${enrollment.generation}.`,
      };
    }
    if (!invocation.claimLeaseExpiresAt) {
      return {
        ok: false,
        code: "claim_lease_missing",
        message: "Invocation claim is missing a valid lease deadline.",
      };
    }
    if (
      input.operation !== "release_claim"
      && Date.parse(invocation.claimLeaseExpiresAt) <= now.getTime()
    ) {
      return {
        ok: false,
        code: "claim_lease_expired",
        message: "Review invocation claim lease has expired.",
      };
    }
  }

  return { ok: true, principalId, connectorIdentity, enrollment, invocation, route };
}

/**
 * K-WAKE-R3-009: Dedicated authorization predicate for idempotent settlement
 * receipt replay. Authenticates principal, connector, enrollment, workspace/route
 * scope, and receipt ownership BEFORE returning any committed receipt — without
 * requiring a live claim (since the invocation is already settled).
 */
export function authorizeSettlementReceiptRead(input: {
  db: DatabaseHandle;
  workspaces?: WorkspaceRegistry;
  principalRole?: string;
  authenticatedPrincipalId?: string;
  connectionContext?: ConnectionContext;
  requestedEnrollmentId?: string;
  invocationId: string;
  receipt: InvocationSettlementReceipt;
  now?: Date;
}): { ok: true; enrollment: ExternalReviewerEnrollment } | { ok: false; code: string; message: string } {
  const now = input.now ?? new Date();
  if (input.connectionContext?.reviewerContextDenialReason) {
    return {
      ok: false,
      code: input.connectionContext.reviewerContextDenialReason,
      message: `Replay denied by ingress authority (${input.connectionContext.reviewerContextDenialReason}).`,
    };
  }
  const role = input.connectionContext?.authenticatedRole ?? input.principalRole;
  const principalId = (input.connectionContext?.authenticatedPrincipalId ?? input.authenticatedPrincipalId)?.trim();
  const connectorIdentity = input.connectionContext?.connectorIdentity?.trim();
  const serverEnrollmentId = input.connectionContext?.externalEnrollmentId?.trim();
  const requestedEnrollmentId = input.requestedEnrollmentId?.trim();
  const trustedOperator = isVerifiedTrustedOperator(input.connectionContext);
  if (role !== "reviewer" || !principalId || !connectorIdentity) {
    return {
      ok: false,
      code: "replay_unauthorized",
      message: "Authenticated external reviewer installation is required to read settlement receipts.",
    };
  }
  const enrollments = new ExternalReviewerEnrollmentStore(input.db);
  let effectiveEnrollmentId: string | undefined;
  if (!trustedOperator) {
    if (!serverEnrollmentId) {
      return {
        ok: false,
        code: "replay_unauthorized",
        message: "Authenticated external reviewer installation is required to read settlement receipts.",
      };
    }
    if (requestedEnrollmentId && requestedEnrollmentId !== serverEnrollmentId) {
      return {
        ok: false,
        code: "enrollment_mismatch",
        message: "Requested enrollmentId does not match authenticated external reviewer installation.",
      };
    }
    effectiveEnrollmentId = serverEnrollmentId;
  } else if (requestedEnrollmentId) {
    effectiveEnrollmentId = requestedEnrollmentId;
  } else {
    const active = enrollments.listActiveForReviewer(principalId, connectorIdentity, now);
    if (active.length === 1) {
      effectiveEnrollmentId = active[0]!.id;
    } else if (active.length > 1 && serverEnrollmentId && active.some((enr) => enr.id === serverEnrollmentId)) {
      effectiveEnrollmentId = serverEnrollmentId;
    } else {
      effectiveEnrollmentId = serverEnrollmentId;
    }
    if (!effectiveEnrollmentId) {
      return {
        ok: false,
        code: "replay_unauthorized",
        message: "Authenticated external reviewer installation is required to read settlement receipts.",
      };
    }
  }
  if (input.receipt.enrollmentId !== effectiveEnrollmentId) {
    return {
      ok: false,
      code: "receipt_owner_mismatch",
      message: `Settlement receipt for invocation ${input.invocationId} belongs to a different enrollment.`,
    };
  }
  const authz = enrollments.authorize({
    enrollmentId: effectiveEnrollmentId,
    authenticatedPrincipalId: principalId,
    connectorIdentity,
    now,
  });
  if (!authz.ok) {
    return { ok: false, code: authz.reason, message: authz.message };
  }
  const inv = new ReviewerInvocationStore(input.db).get(input.invocationId);
  if (!inv) {
    return { ok: false, code: "invocation_not_found", message: `Unknown invocation: ${input.invocationId}` };
  }
  const projectKeys = resolveWorkspaceProjectKeys(input.workspaces, inv.workspaceSessionId);
  if (!enrollmentAllowsWorkspace(authz.enrollment, inv.workspaceSessionId, projectKeys)) {
    return { ok: false, code: "workspace_forbidden", message: "Invocation workspace is outside enrollment scope." };
  }
  return { ok: true, enrollment: authz.enrollment };
}

/**
 * K-WAKE-R3-026: Resource-scoped operator governance authorization for
 * invocation inspection, recovery, and cancellation.
 */
export function authorizeInvocationGovernance(input: {
  db: DatabaseHandle;
  operatorPrincipalId: string;
  globalRecoveryCapability?: boolean;
  invocation: ReviewerInvocation;
}): { allowed: true } | { allowed: false; code: string; message: string } {
  if (input.globalRecoveryCapability === true) {
    return { allowed: true };
  }
  // Check enrollment owner if invocation is assigned to an enrollment
  if (input.invocation.enrollmentId) {
    const enr = new ExternalReviewerEnrollmentStore(input.db).get(input.invocation.enrollmentId);
    if (enr && enr.ownerPrincipalId === input.operatorPrincipalId) {
      return { allowed: true };
    }
    if (enr && enr.ownerPrincipalId !== input.operatorPrincipalId) {
      return {
        allowed: false,
        code: "invocation_owner_mismatch",
        message: `Forbidden: invocation ${input.invocation.id} belongs to enrollment owned by "${enr.ownerPrincipalId}", not "${input.operatorPrincipalId}".`,
      };
    }
  }
  // Check route owner
  const routeRow = input.db.sqlite.prepare(
    "select owner_principal_id as ownerPrincipalId from review_routes where id = ? limit 1",
  ).get(input.invocation.routeId) as { ownerPrincipalId?: string } | undefined;
  if (routeRow?.ownerPrincipalId) {
    if (routeRow.ownerPrincipalId === input.operatorPrincipalId) {
      return { allowed: true };
    }
    return {
      allowed: false,
      code: "invocation_owner_mismatch",
      message: `Forbidden: invocation ${input.invocation.id} belongs to route owned by "${routeRow.ownerPrincipalId}", not "${input.operatorPrincipalId}".`,
    };
  }
  return {
    allowed: false,
    code: "invocation_owner_unknown",
    message: `Forbidden: cannot establish operator ownership for invocation ${input.invocation.id}.`,
  };
}
