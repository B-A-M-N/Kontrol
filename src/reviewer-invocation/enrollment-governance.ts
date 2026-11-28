/**
 * External Reviewer Enrollment Governance Authority (K-WAKE-R2-003).
 *
 * Enforces:
 * - Explicit governance capabilities (`reviewer:manage_enrollment`, `reviewer:manage_scope`,
 *   `reviewer:revoke_enrollment`, `reviewer:rotate_credentials`).
 * - Automated reviewers, workers, peers, and federated participants can NEVER administer enrollments.
 * - Workspace ownership & durable project identity binding on enrollment creation.
 * - Route ownership validation (every allowedRouteId must belong to an authorized workspace & owner).
 * - Owner-scoped pause, resume, credential rotation, and revocation (Reviewer A cannot touch Reviewer B).
 * - Audited event log entries for all governance transitions.
 */
import type { BridgeConfig } from "../bridge/context.js";
import type { DatabaseHandle } from "../db/client.js";
import type { EventStore } from "../event-log.js";
import { authorizeParticipantGovernance } from "../participants/governance-authority.js";
import { resolvePrincipalAuthorizedWorkspaces } from "../participants/workspace-authority.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import {
  ExternalReviewerEnrollmentStore,
  type CreateEnrollmentInput,
} from "./enrollment-store.js";
import type {
  ExternalReviewerEnrollment,
  ExternalReviewerGovernanceCapability,
} from "./types.js";

const GOVERNANCE_CAP_MAP: Record<ExternalReviewerGovernanceCapability, "participant:approve_enrollment" | "participant:manage_workspace_scope" | "participant:revoke" | "participant:rotate_credentials"> = {
  "reviewer:manage_enrollment": "participant:approve_enrollment",
  "reviewer:manage_scope": "participant:manage_workspace_scope",
  "reviewer:revoke_enrollment": "participant:revoke",
  "reviewer:rotate_credentials": "participant:rotate_credentials",
};

export interface EnrollmentGovernanceResult<T> {
  ok: true;
  data: T;
}

export interface EnrollmentGovernanceDenied {
  ok: false;
  code: string;
  message: string;
}

export type GovernanceOutcome<T> = EnrollmentGovernanceResult<T> | EnrollmentGovernanceDenied;

export function authorizeEnrollmentGovernance(
  config: Pick<BridgeConfig, "principalRole" | "principalId" | "connectionContext">,
  capability: ExternalReviewerGovernanceCapability,
): { allowed: true; operatorPrincipalId: string } | { allowed: false; code: string; message: string } {
  const ctx = config.connectionContext;
  if (
    ctx?.invocationReviewerCatalog
    || ctx?.effectiveMcpProfile === "external_invocation_reviewer"
    || (ctx?.externalEnrollmentId && ctx.authSource !== "tunnel_reviewer")
  ) {
    return {
      allowed: false,
      code: "governance_forbidden",
      message: `Forbidden: external invocation reviewer sessions cannot exercise governance capability '${capability}'.`,
    };
  }
  const decision = authorizeParticipantGovernance(config, GOVERNANCE_CAP_MAP[capability]);
  if (!decision.allowed || !decision.operatorPrincipalId) {
    return {
      allowed: false,
      code: "governance_forbidden",
      message: decision.reason ?? `Forbidden: lacks governance capability '${capability}'.`,
    };
  }
  return { allowed: true, operatorPrincipalId: decision.operatorPrincipalId };
}

export interface EnrollmentGovernanceDeps {
  db: DatabaseHandle;
  workspaces?: WorkspaceRegistry;
  reviewRoutes?: ReviewRouteStore;
  eventStore?: Pick<EventStore, "appendEvent">;
}

export function createEnrollmentGovernanceService(deps: EnrollmentGovernanceDeps) {
  const store = new ExternalReviewerEnrollmentStore(deps.db);

  function assertCanAdministerEnrollment(
    operatorPrincipalId: string,
    enrollment: ExternalReviewerEnrollment,
    config: Pick<BridgeConfig, "connectionContext">,
  ): EnrollmentGovernanceDenied | undefined {
    const isOwner = enrollment.ownerPrincipalId === operatorPrincipalId;
    const hasGlobalRecovery = config.connectionContext?.globalRecoveryCapability === true;
    if (!isOwner && !hasGlobalRecovery) {
      return {
        ok: false,
        code: "enrollment_owner_mismatch",
        message: `Forbidden: enrollment ${enrollment.id} is owned by "${enrollment.ownerPrincipalId}", not "${operatorPrincipalId}".`,
      };
    }
    return undefined;
  }

  return {
    createEnrollment(
      config: Pick<BridgeConfig, "principalRole" | "principalId" | "connectionContext">,
      input: Omit<CreateEnrollmentInput, "ownerPrincipalId">,
    ): GovernanceOutcome<{ enrollment: ExternalReviewerEnrollment; exchangeHandle?: string; exchangeExpiresAt?: string }> {
      const auth = authorizeEnrollmentGovernance(config, "reviewer:manage_enrollment");
      if (!auth.allowed) return { ok: false, code: auth.code, message: auth.message };

      const operatorPrincipalId = auth.operatorPrincipalId;
      const durableProjectIds = new Set<string>(input.allowedProjectIds ?? []);

      // Validate every requested workspace exists and is owned/authorized by the operator.
      if (deps.workspaces) {
        for (const wsId of input.allowedWorkspaceIds) {
          const { target, principalAuthorizedWorkspaceIds } = resolvePrincipalAuthorizedWorkspaces(
            deps.workspaces,
            wsId,
            config.connectionContext,
          );
          if (!principalAuthorizedWorkspaceIds.has(wsId)) {
            return {
              ok: false,
              code: "workspace_not_authorized",
              message: `Forbidden: operator "${operatorPrincipalId}" is not authorized to enroll external reviewers for workspace "${wsId}".`,
            };
          }
          try {
            const ws = deps.workspaces.getWorkspace(wsId) as { ownerPrincipalId?: string; projectId?: string; sourceRoot?: string; root?: string };
            if (ws.ownerPrincipalId && ws.ownerPrincipalId !== operatorPrincipalId && config.connectionContext?.globalRecoveryCapability !== true) {
              return {
                ok: false,
                code: "workspace_owner_mismatch",
                message: `Forbidden: workspace "${wsId}" is owned by "${ws.ownerPrincipalId}", not "${operatorPrincipalId}".`,
              };
            }
          } catch {
            return {
              ok: false,
              code: "workspace_not_found",
              message: `Unknown workspace "${wsId}".`,
            };
          }
          if (target.projectId) durableProjectIds.add(`project:${target.projectId}`);
          if (target.canonicalRoot) durableProjectIds.add(`root:${target.canonicalRoot}`);
        }
      }

      // Validate every requested route belongs to an authorized workspace and owner.
      if (input.allowedRouteIds && input.allowedRouteIds.length > 0) {
        for (const routeId of input.allowedRouteIds) {
          const routeRow = deps.db.sqlite.prepare(`
            select r.id, r.owner_principal_id as ownerPrincipalId, ws.workspace_session_id as workspaceSessionId
              from review_routes r
              left join work_sessions ws on ws.id = r.work_session_id
             where r.id = ?
             limit 1
          `).get(routeId) as { id?: string; ownerPrincipalId?: string; workspaceSessionId?: string } | undefined;
          if (!routeRow?.id) {
            return {
              ok: false,
              code: "route_not_found",
              message: `Unknown route "${routeId}" in allowedRouteIds.`,
            };
          }
          if (
            routeRow.ownerPrincipalId
            && routeRow.ownerPrincipalId !== operatorPrincipalId
            && config.connectionContext?.globalRecoveryCapability !== true
          ) {
            return {
              ok: false,
              code: "route_owner_mismatch",
              message: `Forbidden: route "${routeId}" is owned by "${routeRow.ownerPrincipalId}", not "${operatorPrincipalId}".`,
            };
          }
          if (routeRow.workspaceSessionId && !input.allowedWorkspaceIds.includes(routeRow.workspaceSessionId)) {
            return {
              ok: false,
              code: "route_workspace_mismatch",
              message: `Forbidden: route "${routeId}" belongs to workspace "${routeRow.workspaceSessionId}", which is not in allowedWorkspaceIds.`,
            };
          }
        }
      }

      // K-WAKE-R3-024: Validate transportConfigId ownership when supplied.
      if (input.transportConfigId?.trim()) {
        const cfgRow = deps.db.sqlite.prepare(
          "select owner_principal_id as ownerPrincipalId, kind, status from reviewer_transport_configs where id = ? limit 1",
        ).get(input.transportConfigId.trim()) as { ownerPrincipalId?: string; kind?: string; status?: string } | undefined;
        if (!cfgRow) {
          return { ok: false, code: "transport_config_not_found", message: `Unknown transport configuration "${input.transportConfigId}".` };
        }
        if (cfgRow.status !== "active") {
          return { ok: false, code: "transport_config_disabled", message: `Transport configuration "${input.transportConfigId}" is ${cfgRow.status}.` };
        }
        if (cfgRow.ownerPrincipalId !== operatorPrincipalId && config.connectionContext?.globalRecoveryCapability !== true) {
          return { ok: false, code: "transport_config_owner_mismatch", message: "Forbidden: transport configuration belongs to a different owner." };
        }
        if (input.transport && cfgRow.kind !== input.transport) {
          return { ok: false, code: "transport_config_kind_mismatch", message: `Transport configuration kind "${cfgRow.kind}" does not match enrollment transport "${input.transport}".` };
        }
      }

      try {
        // K-WAKE-R3-003: Never return raw bearer credentials (`krv_...`) through MCP.
        // Issue a short-lived one-time exchange handle (`krvx_...`) for out-of-band redemption.
        const created = store.createWithCredential({
          ...input,
          issueCredential: false,
          ownerPrincipalId: operatorPrincipalId,
          allowedProjectIds: [...durableProjectIds],
        });
        let exchangeHandle: string | undefined;
        let exchangeExpiresAt: string | undefined;
        if (input.issueCredential) {
          const ex = store.issueCredentialExchange(created.enrollment.id);
          exchangeHandle = ex?.exchangeHandle;
          exchangeExpiresAt = ex?.expiresAt;
        }
        deps.eventStore?.appendEvent({
          type: "reviewer.enrollment.created",
          sessionId: "system",
          payload: {
            enrollmentId: created.enrollment.id,
            ownerPrincipalId: operatorPrincipalId,
            reviewerPrincipalId: created.enrollment.reviewerPrincipalId,
            provider: created.enrollment.provider,
            transport: created.enrollment.transport,
            generation: created.enrollment.generation,
          },
        });
        return {
          ok: true,
          data: {
            enrollment: created.enrollment,
            ...(exchangeHandle ? { exchangeHandle, exchangeExpiresAt } : {}),
          },
        };
      } catch (error) {
        return {
          ok: false,
          code: "invalid_enrollment",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },

    transitionStatus(
      config: Pick<BridgeConfig, "principalRole" | "principalId" | "connectionContext">,
      input: { enrollmentId: string; status: "active" | "paused" | "revoked"; expectedGeneration?: number },
    ): GovernanceOutcome<ExternalReviewerEnrollment> {
      const cap: ExternalReviewerGovernanceCapability =
        input.status === "revoked" ? "reviewer:revoke_enrollment" : "reviewer:manage_enrollment";
      const auth = authorizeEnrollmentGovernance(config, cap);
      if (!auth.allowed) return { ok: false, code: auth.code, message: auth.message };

      const existing = store.get(input.enrollmentId);
      if (!existing) {
        return { ok: false, code: "enrollment_not_found", message: `Unknown enrollment: ${input.enrollmentId}` };
      }
      const ownerErr = assertCanAdministerEnrollment(auth.operatorPrincipalId, existing, config);
      if (ownerErr) return ownerErr;

      try {
        const updated = store.setStatus(input.enrollmentId, input.status, input.expectedGeneration);
        if (!updated) {
          return { ok: false, code: "enrollment_not_found", message: `Unknown enrollment: ${input.enrollmentId}` };
        }
        deps.eventStore?.appendEvent({
          type: `reviewer.enrollment.${input.status === "revoked" ? "revoked" : input.status === "paused" ? "paused" : "resumed"}`,
          sessionId: "system",
          payload: {
            enrollmentId: updated.id,
            operatorPrincipalId: auth.operatorPrincipalId,
            status: updated.status,
            generation: updated.generation,
          },
        });
        return { ok: true, data: updated };
      } catch (error) {
        return {
          ok: false,
          code: "enrollment_transition_failed",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },

    rotateCredential(
      config: Pick<BridgeConfig, "principalRole" | "principalId" | "connectionContext">,
      input: { enrollmentId: string; expectedGeneration?: number },
    ): GovernanceOutcome<{ enrollment: ExternalReviewerEnrollment; exchangeHandle: string; exchangeExpiresAt: string }> {
      const auth = authorizeEnrollmentGovernance(config, "reviewer:rotate_credentials");
      if (!auth.allowed) return { ok: false, code: auth.code, message: auth.message };

      const existing = store.get(input.enrollmentId);
      if (!existing) {
        return { ok: false, code: "enrollment_not_found", message: `Unknown enrollment: ${input.enrollmentId}` };
      }
      const ownerErr = assertCanAdministerEnrollment(auth.operatorPrincipalId, existing, config);
      if (ownerErr) return ownerErr;

      try {
        // K-WAKE-R3-003: Issue one-time exchange handle instead of returning raw bearer token via MCP.
        const issued = store.issueCredentialExchange(input.enrollmentId, input.expectedGeneration);
        if (!issued) {
          return { ok: false, code: "enrollment_not_rotatable", message: `Enrollment ${input.enrollmentId} cannot rotate credentials.` };
        }
        deps.eventStore?.appendEvent({
          type: "reviewer.enrollment.credential_exchange_issued",
          sessionId: "system",
          payload: {
            enrollmentId: issued.enrollment.id,
            operatorPrincipalId: auth.operatorPrincipalId,
            generation: issued.enrollment.generation,
            expiresAt: issued.expiresAt,
          },
        });
        return {
          ok: true,
          data: {
            enrollment: issued.enrollment,
            exchangeHandle: issued.exchangeHandle,
            exchangeExpiresAt: issued.expiresAt,
          },
        };
      } catch (error) {
        return {
          ok: false,
          code: "credential_rotation_failed",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
