/**
 * Thin MCP Bridge for External Reviewer Invocation & Enrollment Governance
 * (K-WAKE-R2-003, K-WAKE-R2-004, K-WAKE-R2-006..008, K-WAKE-R2-014, K-WAKE-R2-017, K-WAKE-R2-019).
 *
 * This module owns ONLY MCP tool registration, argument schema validation,
 * delegation to the authoritative services in `src/reviewer-invocation/`, and
 * response projection. All governance, authorization, claim atomicity,
 * checkpoint inspection, settlement, and recovery logic live in their dedicated
 * authority modules.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import type { BridgeConfig } from "./context.js";
import { livePrincipalId } from "./shared.js";
import { authorizeReviewerInvocationOperation } from "../reviewer-invocation/authority.js";
import { providerAdapterRegistry } from "../reviewer-invocation/providers/registry.js";
import { REVIEWER_TOOL_ZOD_SCHEMAS } from "../reviewer-invocation/catalog-descriptor.js";
import { createInvocationClaimService } from "../reviewer-invocation/claim-service.js";
import {
  authorizeEnrollmentGovernance,
  createEnrollmentGovernanceService,
} from "../reviewer-invocation/enrollment-governance.js";
import { createInvocationInspectionService } from "../reviewer-invocation/inspection-service.js";
import { ReviewerInvocationStore } from "../reviewer-invocation/invocation-store.js";
import {
  buildInvocationOperatorProjections,
  reconcileInvocationForOperator,
} from "../reviewer-invocation/recovery.js";
import { createInvocationSettlementService } from "../reviewer-invocation/settlement-service.js";
import { ReviewerTransportConfigRegistry } from "../reviewer-invocation/transports/registry.js";
import type { ReviewerTransportConfiguration } from "../reviewer-invocation/types.js";
import {
  ExternalExecutionObservationStore,
  QualificationEvidenceError,
} from "../qualification/external-execution-observations.js";
import { readRuntimeIdentity } from "../runtime-identity.js";
import {
  ALL_REVIEWER_CAPABILITIES,
  type ReviewerCapability,
} from "../reviewer-invocation/types.js";

const CAPABILITY_ENUM = z.enum(
  [...ALL_REVIEWER_CAPABILITIES] as [ReviewerCapability, ...ReviewerCapability[]],
);

const TRANSPORT_ENUM = z.enum([
  "mcp_app",
  "native_cdp",
  "mcp_events",
  "https_webhook",
  "email_relay",
  "scheduled_pull",
  "manual",
]);

function err(text: string, code?: string) {
  return {
    content: [{ type: "text" as const, text: code ? `[${code}] ${text}` : text }],
    isError: true as const,
  };
}

export function registerInvocationReviewerTools(server: McpServer, config: BridgeConfig): void {
  const getServices = () => {
    if (!config.db) return undefined;
    const governance = createEnrollmentGovernanceService({
      db: config.db,
      workspaces: config.workspaces,
      reviewRoutes: config.reviewRoutes,
      eventStore: config.eventStore,
    });
    const claims = createInvocationClaimService({
      db: config.db,
      reviewRoutes: config.reviewRoutes,
      workspaces: config.workspaces,
      extraProtectedPaths: config.serverConfig?.webuiExtraProtectedPaths,
    });
    const inspections = createInvocationInspectionService({
      db: config.db,
      reviewRoutes: config.reviewRoutes,
      reviewCheckpoints: config.reviewCheckpoints,
      workspaces: config.workspaces,
      workSessions: config.workSessions,
      extraProtectedPaths: config.serverConfig?.webuiExtraProtectedPaths,
    });
    const settlements = createInvocationSettlementService({
      db: config.db,
      reviewRoutes: config.reviewRoutes,
      workspaces: config.workspaces,
      workSessions: config.workSessions,
      reviewWorkflow: config.reviewWorkflow,
      inspectionService: inspections,
      agentMessages: config.agentMessages,
      agentRegistry: config.agentRegistry,
      dispatchOutbox: config.dispatchOutbox,
      supervisorRuns: config.supervisorRuns,
      modelDecisions: config.modelDecisions,
      onSupervisorDecisionCommitted: config.onSupervisorResume,
      eventStore: config.eventStore,
      extraProtectedPaths: config.serverConfig?.webuiExtraProtectedPaths,
    });
    return { governance, claims, inspections, settlements };
  };

  // ---- Enrollment Governance Tools (Owner/Operator only) ----

  registerAppTool(
    server,
    "enroll_external_reviewer",
    {
      title: "Enroll external reviewer installation",
      description: "Owner/operator-only: create a durable ExternalReviewerEnrollment binding an external reviewer principal + connector to owned workspaces, durable project identities, optional routes, capabilities, and an optional dedicated bearer credential.",
      inputSchema: {
        reviewerPrincipalId: z.string().min(1),
        connectorIdentity: z.string().min(1),
        provider: z.string().min(1),
        allowedWorkspaceIds: z.array(z.string().min(1)).min(1),
        allowedRouteIds: z.array(z.string().min(1)).optional(),
        transport: TRANSPORT_ENUM.optional(),
        capabilities: z.array(CAPABILITY_ENUM).optional(),
        transportConfigId: z.string().min(1).optional(),
        issueCredential: z.boolean().optional(),
        expiresAt: z.string().optional(),
      },
      outputSchema: {
        enrollment: z.record(z.string(), z.unknown()),
        exchangeHandle: z.string().optional(),
        exchangeExpiresAt: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async (args) => {
      const svc = getServices();
      if (!svc) return err("Database unavailable.");
      const res = svc.governance.createEnrollment(config, args);
      if (!res.ok) return err(res.message, res.code);
      return {
        content: [{ type: "text" as const, text: `Enrolled external reviewer ${res.data.enrollment.id} (${res.data.enrollment.provider}/${res.data.enrollment.transport}).${res.data.exchangeHandle ? " One-time out-of-band credential exchange handle issued (redeem via CLI; raw bearer tokens are never returned through MCP)." : ""}` }],
        structuredContent: {
          enrollment: res.data.enrollment as unknown as Record<string, unknown>,
          ...(res.data.exchangeHandle ? { exchangeHandle: res.data.exchangeHandle } : {}),
          ...(res.data.exchangeExpiresAt ? { exchangeExpiresAt: res.data.exchangeExpiresAt } : {}),
        },
      };
    },
  );

  registerAppTool(
    server,
    "revoke_external_reviewer",
    {
      title: "Revoke external reviewer enrollment",
      description: "Owner/operator-only: atomically revoke an owned ExternalReviewerEnrollment and fence its active claims and event subscriptions.",
      inputSchema: {
        enrollmentId: z.string().min(1),
        expectedGeneration: z.number().int().positive().optional(),
      },
      outputSchema: {
        revoked: z.boolean(),
        enrollmentId: z.string(),
        generation: z.number().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ enrollmentId, expectedGeneration }) => {
      const svc = getServices();
      if (!svc) return err("Database unavailable.");
      const res = svc.governance.transitionStatus(config, { enrollmentId, status: "revoked", expectedGeneration });
      if (!res.ok) return err(res.message, res.code);
      // K-REV (B1): terminate active transports admitted under this
      // enrollment immediately after the durable revocation.
      config.onExternalEnrollmentRevoked?.(enrollmentId);
      return {
        content: [{ type: "text" as const, text: `Revoked external reviewer enrollment ${enrollmentId} (generation=${res.data.generation}).` }],
        structuredContent: { revoked: true, enrollmentId, generation: res.data.generation },
      };
    },
  );

  registerAppTool(
    server,
    "pause_external_reviewer",
    {
      title: "Pause or resume external reviewer enrollment",
      description: "Owner/operator-only: pause (fencing active claims) or resume an owned ExternalReviewerEnrollment.",
      inputSchema: {
        enrollmentId: z.string().min(1),
        status: z.enum(["paused", "active"]),
        expectedGeneration: z.number().int().positive().optional(),
      },
      outputSchema: {
        enrollmentId: z.string(),
        status: z.string(),
        generation: z.number(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ enrollmentId, status, expectedGeneration }) => {
      const svc = getServices();
      if (!svc) return err("Database unavailable.");
      const res = svc.governance.transitionStatus(config, { enrollmentId, status, expectedGeneration });
      if (!res.ok) return err(res.message, res.code);
      return {
        content: [{ type: "text" as const, text: `Updated enrollment ${enrollmentId} to ${res.data.status} (generation=${res.data.generation}).` }],
        structuredContent: { enrollmentId, status: res.data.status, generation: res.data.generation },
      };
    },
  );

  registerAppTool(
    server,
    "rotate_external_reviewer_credential",
    {
      title: "Issue one-time credential rotation exchange handle",
      description: "Owner/operator-only: issue a short-lived one-time out-of-band credential exchange handle (`krvx_...`) for an owned ExternalReviewerEnrollment. Raw bearer credentials are never returned through MCP.",
      inputSchema: {
        enrollmentId: z.string().min(1),
        expectedGeneration: z.number().int().positive().optional(),
      },
      outputSchema: {
        enrollmentId: z.string(),
        generation: z.number(),
        exchangeHandle: z.string(),
        exchangeExpiresAt: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ enrollmentId, expectedGeneration }) => {
      const svc = getServices();
      if (!svc) return err("Database unavailable.");
      const res = svc.governance.rotateCredential(config, { enrollmentId, expectedGeneration });
      if (!res.ok) return err(res.message, res.code);
      return {
        content: [{ type: "text" as const, text: `Issued one-time credential exchange handle for enrollment ${enrollmentId} (expires ${res.data.exchangeExpiresAt}).` }],
        structuredContent: {
          enrollmentId,
          generation: res.data.enrollment.generation,
          exchangeHandle: res.data.exchangeHandle,
          exchangeExpiresAt: res.data.exchangeExpiresAt,
        },
      };
    },
  );

  registerAppTool(
    server,
    "register_reviewer_transport_config",
    {
      title: "Register installation-specific external reviewer transport configuration",
      description: "Owner/operator-only: register a per-installation HTTPS webhook (generic, Slack notification, Claude Routines, ChatGPT Workspace Agents), or email relay transport configuration owned by the authenticated operator. Provider-specific fields are validated by the provider adapter's authoritative installation validator.",
      inputSchema: {
        kind: z.enum(["https_webhook", "email_relay"]),
        providerAdapterId: z.string().min(1).optional(),
        endpointRef: z.string().min(1).optional(),
        credentialRef: z.string().min(1).optional(),
        deliveryProfileId: z.string().min(1).optional(),
        recipientRef: z.string().min(1).optional(),
        // K18-005: Slack installation binding (slack_notification adapter).
        slackTeamId: z.string().min(1).optional(),
        channelId: z.string().min(1).optional(),
        threadTs: z.string().min(1).optional(),
        triggerMode: z.enum(["notification_only"]).optional(),
      },
      outputSchema: {
        transportConfig: z.record(z.string(), z.unknown()),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async (args) => {
      const auth = authorizeEnrollmentGovernance(config, "reviewer:manage_enrollment");
      if (!auth.allowed) return err(auth.message, auth.code);
      if (!config.db) return err("Database unavailable.");
      const registry = new ReviewerTransportConfigRegistry(config.db);
      if (args.kind === "https_webhook") {
        if (!args.endpointRef || !args.credentialRef) {
          return err("https_webhook transport configuration requires endpointRef and credentialRef.", "invalid_transport_config");
        }
        const providerAdapterId = args.providerAdapterId ?? "generic_webhook";
        // K18-005: discriminated provider installation configuration. Slack
        // requires its full team/channel/mode binding; the provider adapter's
        // authoritative validator runs on the COMPLETE configuration.
        const slackConfig = providerAdapterId === "slack_notification"
          ? {
            slackTeamId: args.slackTeamId ?? "",
            channelId: args.channelId ?? "",
            credentialRef: args.credentialRef,
            triggerMode: args.triggerMode ?? "notification_only",
            ...(args.threadTs ? { threadTs: args.threadTs } : {}),
          }
          : undefined;
        if (providerAdapterId === "slack_notification" && (!args.slackTeamId || !args.channelId)) {
          return err("slack_notification requires slackTeamId and channelId.", "invalid_transport_config");
        }
        const durableConfig: ReviewerTransportConfiguration = {
          kind: "https_webhook",
          providerAdapterId,
          endpointRef: args.endpointRef,
          credentialRef: args.credentialRef,
          ...(slackConfig ?? {}),
        } as ReviewerTransportConfiguration;
        // K18-006: the registry's OWN mutation boundary enforces the
        // authoritative provider/transport validation — this call either
        // succeeds fully validated or throws fail-closed.
        let stored;
        try {
          stored = registry.register({
            ownerPrincipalId: auth.operatorPrincipalId,
            config: durableConfig,
          });
        } catch (error) {
          return err(error instanceof Error ? error.message : String(error), "incompatible_provider_installation");
        }
        return {
          content: [{ type: "text" as const, text: `Registered https_webhook transport configuration ${stored.id} (provider ${providerAdapterId}).` }],
          structuredContent: { transportConfig: stored as unknown as Record<string, unknown> },
        };
      }
      if (!args.deliveryProfileId || !args.recipientRef) {
        return err("email_relay transport configuration requires deliveryProfileId and recipientRef.", "invalid_transport_config");
      }
      // K-WAKE-R6-015: Explicitly constrain email_relay to the single supported global profile.
      if (args.deliveryProfileId !== "global") {
        return err(
          `Unsupported email deliveryProfileId "${args.deliveryProfileId}". Only the single global profile ("global") is supported.`,
          "unsupported_delivery_profile",
        );
      }
      const stored = registry.register({
        ownerPrincipalId: auth.operatorPrincipalId,
        config: {
          kind: "email_relay",
          deliveryProfileId: args.deliveryProfileId,
          recipientRef: args.recipientRef,
        },
      });
      return {
        content: [{ type: "text" as const, text: `Registered email_relay transport configuration ${stored.id}.` }],
        structuredContent: { transportConfig: stored as unknown as Record<string, unknown> },
      };
    },
  );

  registerAppTool(
    server,
    "manage_reviewer_transport_config",
    {
      title: "Inspect, list, update, or disable external reviewer transport configurations",
      description: "Owner/operator-only: manage per-installation HTTPS webhook or email relay transport configurations (K-WAKE-R4-018).",
      inputSchema: {
        action: z.enum(["list", "inspect", "update", "disable"]),
        configId: z.string().min(1).optional(),
        providerAdapterId: z.string().min(1).optional(),
        endpointRef: z.string().min(1).optional(),
        credentialRef: z.string().min(1).optional(),
        deliveryProfileId: z.string().min(1).optional(),
        recipientRef: z.string().min(1).optional(),
        expectedUpdatedAt: z.string().optional(),
      },
      outputSchema: {
        transportConfig: z.record(z.string(), z.unknown()).optional(),
        transportConfigs: z.array(z.record(z.string(), z.unknown())).optional(),
        fencedInvocations: z.number().int().nonnegative().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      const auth = authorizeEnrollmentGovernance(config, "reviewer:manage_enrollment");
      if (!auth.allowed) return err(auth.message, auth.code);
      if (!config.db) return err("Database unavailable.");
      const registry = new ReviewerTransportConfigRegistry(config.db);
      if (args.action === "list") {
        const list = registry.listForOwner(auth.operatorPrincipalId);
        return {
          content: [{ type: "text" as const, text: `Found ${list.length} transport configuration(s).` }],
          structuredContent: { transportConfigs: list as unknown as Record<string, unknown>[] },
        };
      }
      if (!args.configId) return err("configId is required for inspect, update, or disable.", "invalid_request");
      if (args.action === "inspect") {
        const stored = registry.get(args.configId);
        if (!stored || stored.ownerPrincipalId !== auth.operatorPrincipalId) {
          return err(`Transport configuration "${args.configId}" not found or not owned by caller.`, "not_found");
        }
        return {
          content: [{ type: "text" as const, text: `Transport configuration ${stored.id} (${stored.kind}, status=${stored.status}).` }],
          structuredContent: { transportConfig: stored as unknown as Record<string, unknown> },
        };
      }
      if (args.action === "disable") {
        const disabled = registry.disable(args.configId, auth.operatorPrincipalId);
        if (!disabled.ok) return err(disabled.message, disabled.code);
        return {
          content: [{ type: "text" as const, text: `Disabled transport configuration ${disabled.config.id} (fenced ${disabled.fencedInvocations} pending invocation(s)).` }],
          structuredContent: {
            transportConfig: disabled.config as unknown as Record<string, unknown>,
            fencedInvocations: disabled.fencedInvocations,
          },
        };
      }
      const existing = registry.get(args.configId);
      if (!existing || existing.ownerPrincipalId !== auth.operatorPrincipalId) {
        return err(`Transport configuration "${args.configId}" not found or not owned by caller.`, "not_found");
      }
      if (existing.config.kind !== "https_webhook" && existing.config.kind !== "email_relay") {
        return err(`Transport configuration kind "${existing.config.kind}" cannot be updated through this tool.`, "unsupported_kind");
      }
      const updatedConfig = existing.config.kind === "https_webhook"
        ? {
            kind: "https_webhook" as const,
            providerAdapterId: args.providerAdapterId ?? existing.config.providerAdapterId,
            endpointRef: args.endpointRef ?? existing.config.endpointRef,
            credentialRef: args.credentialRef ?? existing.config.credentialRef,
          }
        : {
            kind: "email_relay" as const,
            deliveryProfileId: args.deliveryProfileId ?? existing.config.deliveryProfileId,
            recipientRef: args.recipientRef ?? existing.config.recipientRef,
          };
      const updated = registry.update({
        id: args.configId,
        ownerPrincipalId: auth.operatorPrincipalId,
        config: updatedConfig,
        expectedUpdatedAt: args.expectedUpdatedAt,
      });
      if (!updated.ok) return err(updated.message, updated.code);
      return {
        content: [{ type: "text" as const, text: `Updated transport configuration ${updated.config.id}.` }],
        structuredContent: { transportConfig: updated.config as unknown as Record<string, unknown> },
      };
    },
  );

  // ---- Operator Recovery & Projection Tools (K-WAKE-R2-017) ----

  registerAppTool(
    server,
    "list_reviewer_invocations",
    {
      title: "List external reviewer invocations and recovery status",
      description: "Owner/operator-only: inspect external reviewer invocations, transport delivery receipts, pickup/inspection status, deadlines, blockers, and available recovery actions.",
      inputSchema: {
        workSessionId: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      outputSchema: {
        invocations: z.array(z.record(z.string(), z.unknown())),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ workSessionId, limit }) => {
      const auth = authorizeEnrollmentGovernance(config, "reviewer:manage_enrollment");
      if (!auth.allowed) return err(auth.message, auth.code);
      if (!config.db) return err("Database unavailable.");
      const projections = buildInvocationOperatorProjections(config.db, {
        workSessionId,
        limit,
        operatorPrincipalId: auth.operatorPrincipalId,
        globalRecoveryCapability: config.connectionContext?.globalRecoveryCapability === true,
      });
      return {
        content: [{ type: "text" as const, text: `Found ${projections.length} reviewer invocation(s).` }],
        structuredContent: { invocations: projections as unknown as Array<Record<string, unknown>> },
      };
    },
  );

  registerAppTool(
    server,
    "reconcile_reviewer_invocation",
    {
      title: "Reconcile blocked or uncertain reviewer invocation",
      description: "Owner/operator-only: requeue a blocked invocation, confirm absence of an uncertain external execution before retrying, or cancel an invocation.",
      inputSchema: {
        invocationId: z.string().min(1),
        action: z.enum(["requeue", "cancel", "confirm_absent_and_retry"]),
        note: z.string().max(1000).optional(),
      },
      outputSchema: {
        invocationId: z.string(),
        state: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ invocationId, action, note }) => {
      const auth = authorizeEnrollmentGovernance(config, "reviewer:manage_enrollment");
      if (!auth.allowed) return err(auth.message, auth.code);
      if (!config.db) return err("Database unavailable.");
      const res = reconcileInvocationForOperator({
        db: config.db,
        outbox: config.dispatchOutbox,
        eventStore: config.eventStore,
        invocationId,
        operatorPrincipalId: auth.operatorPrincipalId,
        globalRecoveryCapability: config.connectionContext?.globalRecoveryCapability === true,
        action,
        note,
      });
      if (!res.ok) return err(res.message, res.code);
      return {
        content: [{ type: "text" as const, text: `Reconciled invocation ${invocationId} -> ${res.invocation.state}.` }],
        structuredContent: { invocationId: res.invocation.id, state: res.invocation.state },
      };
    },
  );

  // K-WAKE-R10-001..004: Production owner/operator-only external execution
  // observation admission surface. Derives authenticatedObserverId, buildId,
  // enrollmentId, enrollmentGeneration, claimGeneration, observationKind, and
  // evidenceStage strictly from server authority.
  registerAppTool(
    server,
    "record_external_execution_observation",
    {
      title: "Record operator-controlled external execution observation",
      description: "Owner/operator-only: record an authenticated server-owned observation binding an independently initiated external reviewer execution to an active qualification window and exact invocation claim generation.",
      inputSchema: {
        qualificationWindowId: z.string().min(1),
        invocationId: z.string().min(1),
        observedExecutionStartedAt: z.string().min(1),
        observedInvocationClaimedAt: z.string().min(1).optional(),
        externalExecutionId: z.string().min(1).optional(),
        eventId: z.string().min(1).optional(),
        subscriptionId: z.string().min(1).optional(),
        receiverObservedAt: z.string().min(1).optional(),
        supportingEvidenceRef: z.string().min(1).optional(),
        notes: z.string().max(1000).optional(),
      },
      outputSchema: {
        observationId: z.string(),
        qualificationWindowId: z.string(),
        buildId: z.string(),
        deploymentId: z.string().optional(),
        candidateContentSha256: z.string().optional(),
        enrollmentId: z.string(),
        enrollmentGeneration: z.number(),
        invocationId: z.string(),
        claimGeneration: z.number(),
        observedInvocationClaimedAt: z.string(),
        authenticatedObserverId: z.string(),
        observationKind: z.literal("operator_controlled"),
        evidenceStage: z.literal("external_execution_observed"),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({
      qualificationWindowId,
      invocationId,
      observedExecutionStartedAt,
      observedInvocationClaimedAt,
      externalExecutionId,
      eventId,
      subscriptionId,
      receiverObservedAt,
      supportingEvidenceRef,
      notes,
    }) => {
      const auth = authorizeEnrollmentGovernance(config, "reviewer:manage_enrollment");
      if (!auth.allowed) return err(auth.message, auth.code);
      if (!config.db) return err("Database unavailable.");
      try {
        const obsStore = new ExternalExecutionObservationStore(config.db);
        const runtimeIdentity = config.serverConfig?.stateDir
          ? readRuntimeIdentity(config.serverConfig.stateDir)
          : undefined;
        const runtimeAuth = config.runtimeQualificationAuthority?.getRuntimeIdentity?.();
        const expectedBuildId = runtimeAuth?.buildId
          ?? config.runtimeQualificationAuthority?.buildId
          ?? runtimeIdentity?.buildId;
        const expectedCandidateContentSha256 = runtimeAuth?.candidateContentSha256
          ?? config.runtimeQualificationAuthority?.candidateContentSha256;
        const obs = obsStore.recordOperatorControlledObservation({
          qualificationWindowId,
          invocationId,
          authenticatedObserverId: auth.operatorPrincipalId,
          observedExecutionStartedAt,
          ...(observedInvocationClaimedAt ? { observedInvocationClaimedAt } : {}),
          ...(eventId ? { eventId } : {}),
          ...(subscriptionId ? { subscriptionId } : {}),
          ...(receiverObservedAt ? { receiverObservedAt } : {}),
          stateDir: config.runtimeQualificationAuthority?.stateDir ?? config.serverConfig?.stateDir,
          expectedBuildId,
          expectedCandidateContentSha256,
          executionMode: config.runtimeQualificationAuthority?.executionMode ?? "deployment_qualification",
          externalExecutionId,
          supportingEvidenceRef,
          notes,
        });
        return {
          content: [{
            type: "text" as const,
            text: `Recorded operator-controlled observation ${obs.id} for invocation ${obs.invocationId} (claimGen=${obs.claimGeneration}, window=${obs.qualificationWindowId}).`,
          }],
          structuredContent: {
            observationId: obs.id,
            qualificationWindowId: obs.qualificationWindowId,
            buildId: obs.buildId,
            ...(obs.deploymentId ? { deploymentId: obs.deploymentId } : {}),
            ...(obs.candidateContentSha256 ? { candidateContentSha256: obs.candidateContentSha256 } : {}),
            enrollmentId: obs.enrollmentId,
            enrollmentGeneration: obs.enrollmentGeneration,
            invocationId: obs.invocationId,
            claimGeneration: obs.claimGeneration,
            observedInvocationClaimedAt: obs.observedInvocationClaimedAt,
            authenticatedObserverId: obs.authenticatedObserverId,
            observationKind: "operator_controlled" as const,
            evidenceStage: "external_execution_observed" as const,
          },
        };
      } catch (error) {
        const code = error instanceof QualificationEvidenceError ? error.code : "observation_admission_failed";
        return err(error instanceof Error ? error.message : String(error), code);
      }
    },
  );

  // ---- External Invocation Reviewer Tools ----

  const handleClaim = (args: {
    enrollmentId?: string;
    invocationId?: string;
    clientMutationId?: string;
    leaseMs?: number;
    continuationToken?: string;
  }) => {
    const svc = getServices();
    if (!svc) return err("Database unavailable.");
    const res = svc.claims.claim({
      principalRole: config.principalRole,
      authenticatedPrincipalId: livePrincipalId(config),
      connectionContext: config.connectionContext,
      requestedEnrollmentId: args.enrollmentId,
      invocationId: args.invocationId,
      clientMutationId: args.clientMutationId,
      leaseMs: args.leaseMs,
      continuationToken: args.continuationToken,
    });
    if (!res.ok) return err(res.message, res.code);
    if (res.status === "no_pending_review") {
      return {
        content: [{ type: "text" as const, text: "No pending review available for this enrollment." }],
        structuredContent: { status: "no_pending_review" as const },
      };
    }
    if (res.status === "pickup_scan_incomplete") {
      return {
        content: [{ type: "text" as const, text: "Pickup scan reached page budget; call claim_next_review with continuationToken to continue scanning." }],
        structuredContent: {
          status: "pickup_scan_incomplete" as const,
          continuationAvailable: true,
          ...(res.continuationToken ? { continuationToken: res.continuationToken } : {}),
        },
      };
    }
    if (res.status === "already_settled") {
      return {
        content: [{ type: "text" as const, text: `Invocation ${res.invocation?.id ?? ""} was already settled (${res.settlementVerdict ?? "settled"}).` }],
        structuredContent: {
          status: "already_settled" as const,
          recoveredFromIdempotency: true,
          ...(res.invocation ? { invocationId: res.invocation.id } : {}),
          ...(res.settlementVerdict ? { settlementVerdict: res.settlementVerdict } : {}),
          ...(res.settlementFeedbackId ? { settlementFeedbackId: res.settlementFeedbackId } : {}),
        },
      };
    }
    if (!res.invocation) {
      return err("Claim returned no invocation.", "claim_missing_invocation");
    }
    const inv = res.invocation;
    return {
      content: [{ type: "text" as const, text: `Claimed review invocation ${inv.id} for work session ${inv.workSessionId}.` }],
      structuredContent: {
        status: "claimed" as const,
        ...(res.recoveredFromIdempotency ? { recoveredFromIdempotency: true } : {}),
        invocationId: inv.id,
        fencingToken: res.fencingToken,
        leaseExpiresAt: res.leaseExpiresAt,
        routeId: inv.routeId,
        routeEpoch: inv.routeEpoch,
        workSessionId: inv.workSessionId,
        workspaceSessionId: inv.workspaceSessionId,
        ...(inv.handoffId ? { handoffId: inv.handoffId } : {}),
        ...(inv.submissionId ? { submissionId: inv.submissionId } : {}),
        ...(inv.reviewEpoch !== undefined ? { reviewEpoch: inv.reviewEpoch } : {}),
        ...(res.canonicalPacketSha256 ? { packetSha256: res.canonicalPacketSha256 } : {}),
        ...(res.externalPacketSha256 ? { externalPacketSha256: res.externalPacketSha256 } : {}),
        ...(res.packetRepresentation ? { packetRepresentation: res.packetRepresentation } : {}),
        ...(res.snapshotKind ? { snapshotKind: res.snapshotKind } : {}),
        ...(res.snapshotRef ? { snapshotRef: res.snapshotRef } : {}),
        ...(res.packet ? { packet: res.packet } : {}),
      },
    };
  };

  registerAppTool(
    server,
    "get_reviewer_pickup_capabilities",
    {
      title: "Discover reviewer pickup capabilities and work availability",
      description: "Stable capability discovery for scheduled external reviewers: report the enrollment's transport, granted capabilities, lease bounds, and whether an actionable pending invocation currently exists (bounded probe — no claim, no full scan). Designed to survive runtime upgrades; it reports supported operations, it is not a command dispatcher.",
      inputSchema: {
        enrollmentId: z.string().min(1).describe("External reviewer enrollment ID to probe."),
      },
      outputSchema: {
        enrollmentId: z.string(),
        provider: z.string(),
        transport: z.string(),
        capabilities: z.array(z.string()),
        pickupAvailable: z.boolean(),
        pickupModel: z.string(),
        supportedOperations: z.array(z.string()),
        leaseBoundsMs: z.object({ min: z.number(), max: z.number() }).optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ enrollmentId }) => {
      if (!config.db) return err("Database unavailable.", "db_unavailable");
      const auth = authorizeReviewerInvocationOperation({
        db: config.db,
        reviewRoutes: config.reviewRoutes,
        workspaces: config.workspaces,
        principalRole: config.principalRole,
        authenticatedPrincipalId: livePrincipalId(config),
        connectionContext: config.connectionContext,
        requestedEnrollmentId: enrollmentId,
        operation: "claim",
      });
      if (!auth.ok) return err(auth.message, auth.code);
      const invocations = new ReviewerInvocationStore(config.db);
      const pickupAvailable = invocations.hasPickupCandidate({ enrollment: auth.enrollment });
      return {
        content: [{
          type: "text" as const,
          text: `Enrollment ${enrollmentId}: transport ${auth.enrollment.transport}, pickup ${pickupAvailable ? "available" : "empty"}.`,
        }],
        structuredContent: {
          enrollmentId,
          provider: auth.enrollment.provider,
          transport: auth.enrollment.transport,
          capabilities: [...auth.enrollment.capabilities],
          pickupAvailable,
          // Scheduled pull is a PULL mechanism — never claimed as event-driven wake.
          pickupModel: "scheduled_pull",
          supportedOperations: [
            "claim_next_review",
            "claim_review_invocation",
            "get_review_packet",
            "submit_verdict",
          ],
          leaseBoundsMs: { min: 5_000, max: 1_800_000 },
        },
      };
    },
  );

  registerAppTool(
    server,
    "claim_next_review",
    {
      title: "Claim next eligible scheduled review",
      description: "Atomically claim the oldest explicitly authorized pending review invocation and canonical handoff, with durable clientMutationId idempotency.",
      inputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.claim_next_review.input,
      outputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.claim_next_review.output,
      _meta: {},
      annotations: REVIEWER_TOOL_ZOD_SCHEMAS.claim_next_review.annotations,
    },
    async ({ enrollmentId, clientMutationId, leaseMs, continuationToken }) =>
      handleClaim({ enrollmentId, clientMutationId, leaseMs, continuationToken }),
  );

  registerAppTool(
    server,
    "claim_review_invocation",
    {
      title: "Claim exact event-delivered review invocation",
      description: "Atomically claim a specific external reviewer invocation and canonical handoff by ID.",
      inputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.claim_review_invocation.input,
      outputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.claim_review_invocation.output,
      _meta: {},
      annotations: REVIEWER_TOOL_ZOD_SCHEMAS.claim_review_invocation.annotations,
    },
    async ({ enrollmentId, invocationId, clientMutationId, leaseMs }) =>
      handleClaim({ enrollmentId, invocationId, clientMutationId, leaseMs }),
  );

  registerAppTool(
    server,
    "get_review_packet",
    {
      title: "Get canonical review packet for claimed invocation",
      description: "Return the cloud-safe canonical review packet for an actively claimed invocation, recording a server-owned inspection receipt.",
      inputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.get_review_packet.input,
      outputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.get_review_packet.output,
      _meta: {},
      annotations: REVIEWER_TOOL_ZOD_SCHEMAS.get_review_packet.annotations,
    },
    async ({ enrollmentId, invocationId, fencingToken }) => {
      const svc = getServices();
      if (!svc) return err("Database unavailable.");
      const res = svc.inspections.getPacket({
        principalRole: config.principalRole,
        authenticatedPrincipalId: livePrincipalId(config),
        connectionContext: config.connectionContext,
        requestedEnrollmentId: enrollmentId,
        invocationId,
        fencingToken,
      });
      if (!res.ok) return err(res.message, res.code);
      return {
        content: [{ type: "text" as const, text: `Review packet for invocation ${invocationId} (state=${res.state}).` }],
        structuredContent: {
          invocationId: res.invocationId,
          state: res.state,
          packetRepresentation: res.packetRepresentation,
          packetSha256: res.canonicalPacketSha256,
          externalPacketSha256: res.externalPacketSha256,
          inspectionReceiptId: res.inspectionReceiptId,
          packet: res.packet,
        },
      };
    },
  );

  registerAppTool(
    server,
    "read_review_snapshot",
    {
      title: "Read file from exact submitted review snapshot",
      description: "Asynchronously read a file from the exact submitted immutable snapshot via Kontrol's checkpoint service, omitting cloud-protected paths and recording a server-owned inspection receipt.",
      inputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.read_review_snapshot.input,
      outputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.read_review_snapshot.output,
      _meta: {},
      annotations: REVIEWER_TOOL_ZOD_SCHEMAS.read_review_snapshot.annotations,
    },
    async ({ enrollmentId, invocationId, fencingToken, snapshotRef, relativePath, offset, limit }) => {
      const svc = getServices();
      if (!svc) return err("Database unavailable.");
      const res = await svc.inspections.readSnapshotFile({
        principalRole: config.principalRole,
        authenticatedPrincipalId: livePrincipalId(config),
        connectionContext: config.connectionContext,
        requestedEnrollmentId: enrollmentId,
        invocationId,
        fencingToken,
        snapshotRef,
        relativePath,
        offset,
        limit,
      });
      if (!res.ok) return err(res.message, res.code);
      return {
        content: [{ type: "text" as const, text: res.content ?? res.reason ?? "Snapshot read completed." }],
        structuredContent: {
          snapshotRef: res.snapshotRef,
          relativePath: res.relativePath,
          omitted: res.omitted,
          ...(res.binary !== undefined ? { binary: res.binary } : {}),
          ...(res.truncated !== undefined ? { truncated: res.truncated } : {}),
          ...(res.totalBytes !== undefined ? { totalBytes: res.totalBytes } : {}),
          ...(res.canonicalContentSha256 ? { canonicalContentSha256: res.canonicalContentSha256 } : {}),
          ...(res.canonicalTotalBytes !== undefined ? { canonicalTotalBytes: res.canonicalTotalBytes } : {}),
          ...(res.externalContentSha256 ? { externalContentSha256: res.externalContentSha256 } : {}),
          ...(res.externalTotalBytes !== undefined ? { externalTotalBytes: res.externalTotalBytes } : {}),
          ...(res.offsetBytes !== undefined ? { offsetBytes: res.offsetBytes } : {}),
          ...(res.returnedBytes !== undefined ? { returnedBytes: res.returnedBytes } : {}),
          ...(res.nextOffsetBytes !== undefined ? { nextOffsetBytes: res.nextOffsetBytes } : {}),
          inspectionComplete: res.inspectionComplete,
          inspectionReceiptId: res.inspectionReceiptId,
          ...(res.content !== undefined ? { content: res.content } : {}),
          ...(res.reason ? { reason: res.reason } : {}),
        },
      };
    },
  );

  registerAppTool(
    server,
    "renew_review_claim",
    {
      title: "Renew active review invocation claim lease",
      description: "Atomically extend both the invocation and canonical handoff claim lease within configured lifetime bounds.",
      inputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.renew_review_claim.input,
      outputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.renew_review_claim.output,
      _meta: {},
      annotations: REVIEWER_TOOL_ZOD_SCHEMAS.renew_review_claim.annotations,
    },
    async ({ enrollmentId, invocationId, fencingToken, leaseMs }) => {
      const svc = getServices();
      if (!svc) return err("Database unavailable.");
      try {
        const res = svc.claims.renew({
          principalRole: config.principalRole,
          authenticatedPrincipalId: livePrincipalId(config),
          connectionContext: config.connectionContext,
          requestedEnrollmentId: enrollmentId,
          invocationId,
          fencingToken,
          leaseMs,
        });
        if (!res.ok) return err(res.message, res.code);
        return {
          content: [{ type: "text" as const, text: `Renewed claim lease for ${invocationId} until ${res.leaseExpiresAt}.` }],
          structuredContent: { renewed: true, leaseExpiresAt: res.leaseExpiresAt },
        };
      } catch (error) {
        return err(error instanceof Error ? error.message : String(error), "claim_renew_failed");
      }
    },
  );

  registerAppTool(
    server,
    "release_review_claim",
    {
      title: "Release unused or abandoned review invocation claim",
      description: "Atomically release both the active invocation claim and its underlying canonical handoff claim.",
      inputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.release_review_claim.input,
      outputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.release_review_claim.output,
      _meta: {},
      annotations: REVIEWER_TOOL_ZOD_SCHEMAS.release_review_claim.annotations,
    },
    async ({ enrollmentId, invocationId, fencingToken }) => {
      const svc = getServices();
      if (!svc) return err("Database unavailable.");
      const res = svc.claims.release({
        principalRole: config.principalRole,
        authenticatedPrincipalId: livePrincipalId(config),
        connectionContext: config.connectionContext,
        requestedEnrollmentId: enrollmentId,
        invocationId,
        fencingToken,
      });
      if (!res.ok) return err(res.message, res.code);
      return {
        content: [{ type: "text" as const, text: `Released claim on invocation ${invocationId}.` }],
        structuredContent: { released: true, state: res.invocation.state },
      };
    },
  );

  registerAppTool(
    server,
    "report_review_blocker",
    {
      title: "Report external review blocker",
      description: "Record why an actively claimed invocation cannot complete (requires valid claim fencing token and scope).",
      inputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.report_review_blocker.input,
      outputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.report_review_blocker.output,
      _meta: {},
      annotations: REVIEWER_TOOL_ZOD_SCHEMAS.report_review_blocker.annotations,
    },
    async ({ enrollmentId, invocationId, fencingToken, blockerState, blockerCode, reason }) => {
      if (!config.db) return err("Database unavailable.");
      const auth = authorizeReviewerInvocationOperation({
        db: config.db,
        reviewRoutes: config.reviewRoutes,
        workspaces: config.workspaces,
        principalRole: config.principalRole,
        authenticatedPrincipalId: livePrincipalId(config),
        connectionContext: config.connectionContext,
        requestedEnrollmentId: enrollmentId,
        invocationId,
        fencingToken,
        operation: "report_blocker",
      });
      if (!auth.ok) return err(auth.message, auth.code);
      const invocations = new ReviewerInvocationStore(config.db);
      const updated = invocations.markBlocked(invocationId, blockerState, blockerCode, reason, undefined, new Date(), {
        expectedFencingToken: fencingToken,
      });
      if (!updated) return err("Unable to record blocker: claim invalid or invocation terminal.", "blocker_rejected");
      return {
        content: [{ type: "text" as const, text: `Recorded ${blockerState} (${blockerCode}) on invocation ${invocationId}.` }],
        structuredContent: { invocationId: updated.id, state: updated.state },
      };
    },
  );

  // ---- Protocol-Specific Settlement Tools (All 4 Protocols) ----

  registerAppTool(
    server,
    "submit_review_verdict",
    {
      title: "Submit external review verdict via canonical feedback authority",
      description: "Atomically settle a claimed review invocation (`kontrol.review-browser-prompt.v1`) via Kontrol's canonical reviewWorkflow.provideFeedback with server-owned inspection completeness and automated actor classification.",
      inputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.submit_review_verdict.input,
      outputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.submit_review_verdict.output,
      _meta: {},
      annotations: REVIEWER_TOOL_ZOD_SCHEMAS.submit_review_verdict.annotations,
    },
    async ({ enrollmentId, invocationId, fencingToken, packetSha256, verdict, comments, requiredActions }) => {
      const svc = getServices();
      if (!svc) return err("Database unavailable.");
      const res = await svc.settlements.submitReviewVerdict({
        principalRole: config.principalRole,
        authenticatedPrincipalId: livePrincipalId(config),
        connectionContext: config.connectionContext,
        requestedEnrollmentId: enrollmentId,
        invocationId,
        fencingToken,
        packetSha256,
        verdict,
        comments,
        requiredActions,
      });
      if (!res.ok) return err(res.message, res.code);
      return {
        content: [{ type: "text" as const, text: `Committed ${res.verdict} for ${res.workSessionId} via invocation ${res.invocationId}.` }],
        structuredContent: {
          settled: true,
          ...(res.idempotentReplay ? { idempotentReplay: true } : {}),
          invocationId: res.invocationId,
          workSessionId: res.workSessionId,
          verdict: res.verdict,
          ...(res.feedbackId ? { feedbackId: res.feedbackId } : {}),
        },
      };
    },
  );

  registerAppTool(
    server,
    "resolve_consultation",
    {
      title: "Resolve external reviewer consultation invocation",
      description: "Atomically settle a claimed consultation invocation (`kontrol.webui-agent-message.v1`) via Kontrol's canonical agent-message reply authority.",
      inputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.resolve_consultation.input,
      outputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.resolve_consultation.output,
      _meta: {},
      annotations: REVIEWER_TOOL_ZOD_SCHEMAS.resolve_consultation.annotations,
    },
    async ({ enrollmentId, invocationId, fencingToken, replyBody }) => {
      const svc = getServices();
      if (!svc) return err("Database unavailable.");
      const res = svc.settlements.resolveConsultation({
        principalRole: config.principalRole,
        authenticatedPrincipalId: livePrincipalId(config),
        connectionContext: config.connectionContext,
        requestedEnrollmentId: enrollmentId,
        invocationId,
        fencingToken,
        replyBody,
      });
      if (!res.ok) return err(res.message, res.code);
      return {
        content: [{ type: "text" as const, text: `Resolved consultation invocation ${res.invocationId} (reply=${res.replyId}).` }],
        structuredContent: {
          settled: true,
          ...(res.idempotentReplay ? { idempotentReplay: true } : {}),
          invocationId: res.invocationId,
          replyId: res.replyId,
        },
      };
    },
  );

  registerAppTool(
    server,
    "submit_invocation_supervisor_decision",
    {
      title: "Submit external reviewer supervisor decision",
      description: "Atomically settle a claimed supervisor-decision invocation (`kontrol.webui-supervisor-decision.v1`) under automated-reviewer supervisor phase authority.",
      inputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.submit_invocation_supervisor_decision.input,
      outputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.submit_invocation_supervisor_decision.output,
      _meta: {},
      annotations: REVIEWER_TOOL_ZOD_SCHEMAS.submit_invocation_supervisor_decision.annotations,
    },
    async ({ enrollmentId, invocationId, fencingToken, decision, rationale, requiredActions }) => {
      const svc = getServices();
      if (!svc) return err("Database unavailable.");
      const res = svc.settlements.submitSupervisorDecision({
        principalRole: config.principalRole,
        authenticatedPrincipalId: livePrincipalId(config),
        connectionContext: config.connectionContext,
        requestedEnrollmentId: enrollmentId,
        invocationId,
        fencingToken,
        decision,
        rationale,
        requiredActions,
      });
      if (!res.ok) return err(res.message, res.code);
      return {
        content: [{ type: "text" as const, text: `Recorded supervisor decision "${res.decision}" for invocation ${res.invocationId}.` }],
        structuredContent: {
          settled: true,
          ...(res.idempotentReplay ? { idempotentReplay: true } : {}),
          invocationId: res.invocationId,
          decision: res.decision,
        },
      };
    },
  );

  registerAppTool(
    server,
    "acknowledge_approval_notice",
    {
      title: "Acknowledge human approval attention notice",
      description: "Acknowledge receipt of a claimed human approval notice (`kontrol.human-approval-notice.v1`). NEVER approves or settles the underlying permission request.",
      inputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.acknowledge_approval_notice.input,
      outputSchema: REVIEWER_TOOL_ZOD_SCHEMAS.acknowledge_approval_notice.output,
      _meta: {},
      annotations: REVIEWER_TOOL_ZOD_SCHEMAS.acknowledge_approval_notice.annotations,
    },
    async ({ enrollmentId, invocationId, fencingToken, note }) => {
      const svc = getServices();
      if (!svc) return err("Database unavailable.");
      const res = svc.settlements.acknowledgeApprovalNotice({
        principalRole: config.principalRole,
        authenticatedPrincipalId: livePrincipalId(config),
        connectionContext: config.connectionContext,
        requestedEnrollmentId: enrollmentId,
        invocationId,
        fencingToken,
        note,
      });
      if (!res.ok) return err(res.message, res.code);
      return {
        content: [{ type: "text" as const, text: `Acknowledged human approval notice ${res.invocationId} (approval request unchanged).` }],
        structuredContent: {
          acknowledged: true,
          ...(res.idempotentReplay ? { idempotentReplay: true } : {}),
          invocationId: res.invocationId,
        },
      };
    },
  );
}
