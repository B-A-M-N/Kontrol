import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { QualificationKind } from "./runtime-receipts.js";
import { computeCanonicalExternalReviewerCatalogFingerprint } from "../reviewer-invocation/catalog-descriptor.js";
import { CLOUD_EGRESS_POLICY_VERSION } from "../reviewer-invocation/claim-service.js";
import { ScopedTransportCredentialStore } from "../reviewer-invocation/transport-credentials.js";

/** Qualification subjects are the material inputs of a claim. Two runs with
 * different subject material never share a receipt, even on the same build. */
export type QualificationSubject = Record<string, string | number | boolean | null | undefined>;

export function subjectFingerprint(kind: QualificationKind, subject: QualificationSubject): string {
  const normalised = Object.fromEntries(
    Object.entries(subject)
      .filter(([, value]) => value !== undefined && value !== null && value !== "")
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  return createHash("sha256")
    .update(JSON.stringify({ kind, subject: normalised }))
    .digest("hex");
}

export const WEBUI_SUBJECT_KEYS = [
  "buildId", "toolSurfaceVersion", "provider", "conversationMode", "settlementMode",
  "returnPathPrincipalId", "connectorIdentity", "browserProfileId", "browserAuthRevision",
  "webuiProjectBindingId", "webuiProjectBindingRevision", "managedContextSha256",
  "enrollmentId", "invocationMode", "transportVersion", "enrollmentGeneration",
  "credentialGeneration", "transportConfigId", "transportConfigRevision",
  "transportCredentialRefId", "transportCredentialGeneration",
  "reviewerCatalogFingerprint", "cloudEgressPolicyVersion", "protocol",
] as const;

export const HERMES_SUBJECT_KEYS = [
  "buildId", "agentRegistrationId", "agentGeneration", "runtimeGeneration",
  "providerConfigSha256", "provider", "model",
] as const;

export interface QualificationIdentity {
  buildId: string;
  serverVersion: string;
  toolSurfaceVersion: string;
  workspaceAppBuildId?: string;
}

export interface WebUiSubjectMaterial {
  buildId: string;
  toolSurfaceVersion: string;
  provider?: string;
  conversationMode?: "isolated_review" | "isolated_invocation" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation";
  settlementMode?: "reviewer_only" | "delivery_scoped_client";
  returnPathPrincipalId?: string;
  connectorIdentity?: string;
  browserProfileId?: string;
  browserAuthRevision?: string;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: string;
  managedContextSha256?: string;
  enrollmentId?: string;
  invocationMode?: string;
  transportVersion?: string;
  enrollmentGeneration?: number;
  credentialGeneration?: number;
  transportConfigId?: string;
  transportConfigRevision?: string;
  transportCredentialRefId?: string;
  transportCredentialGeneration?: number;
  reviewerCatalogFingerprint?: string;
  cloudEgressPolicyVersion?: string;
  protocol?: string;
  mcpEventsSubscriptionId?: string;
  mcpEventsCallbackIdentitySha256?: string;
  mcpEventsVerificationGeneration?: string;
  mcpEventsProtocolVersion?: string;
}

export function normalizeWebUiSubjectMaterial(material: WebUiSubjectMaterial): Record<string, string> {
  const settlementMode = material.settlementMode === "delivery_scoped_client"
    ? "delivery_scoped_client"
    : undefined;
  const raw: QualificationSubject = {
    buildId: material.buildId,
    toolSurfaceVersion: material.toolSurfaceVersion,
    provider: material.provider?.trim().toLowerCase() || "chatgpt",
    ...(material.conversationMode ? { conversationMode: material.conversationMode } : {}),
    ...(settlementMode ? { settlementMode } : {}),
    ...(material.returnPathPrincipalId?.trim() ? { returnPathPrincipalId: material.returnPathPrincipalId.trim() } : {}),
    ...(material.connectorIdentity?.trim() ? { connectorIdentity: material.connectorIdentity.trim() } : {}),
    browserProfileId: material.browserProfileId,
    browserAuthRevision: material.browserAuthRevision,
    webuiProjectBindingId: material.webuiProjectBindingId,
    webuiProjectBindingRevision: material.webuiProjectBindingRevision,
    managedContextSha256: material.managedContextSha256,
    ...(material.enrollmentId?.trim() ? { enrollmentId: material.enrollmentId.trim() } : {}),
    ...(material.invocationMode?.trim() ? { invocationMode: material.invocationMode.trim() } : {}),
    ...(material.transportVersion?.trim() ? { transportVersion: material.transportVersion.trim() } : {}),
    ...(material.enrollmentGeneration !== undefined ? { enrollmentGeneration: material.enrollmentGeneration } : {}),
    ...(material.credentialGeneration !== undefined ? { credentialGeneration: material.credentialGeneration } : {}),
    ...(material.transportConfigId?.trim() ? { transportConfigId: material.transportConfigId.trim() } : {}),
    ...(material.transportConfigRevision?.trim() ? { transportConfigRevision: material.transportConfigRevision.trim() } : {}),
    ...(material.transportCredentialRefId?.trim() ? { transportCredentialRefId: material.transportCredentialRefId.trim() } : {}),
    ...(material.transportCredentialGeneration !== undefined ? { transportCredentialGeneration: material.transportCredentialGeneration } : {}),
    ...(material.reviewerCatalogFingerprint?.trim() ? { reviewerCatalogFingerprint: material.reviewerCatalogFingerprint.trim() } : {}),
    ...(material.cloudEgressPolicyVersion?.trim() ? { cloudEgressPolicyVersion: material.cloudEgressPolicyVersion.trim() } : {}),
    ...(material.protocol?.trim() ? { protocol: material.protocol.trim() } : {}),
    ...(material.mcpEventsSubscriptionId?.trim() ? { mcpEventsSubscriptionId: material.mcpEventsSubscriptionId.trim() } : {}),
    ...(material.mcpEventsCallbackIdentitySha256?.trim() ? { mcpEventsCallbackIdentitySha256: material.mcpEventsCallbackIdentitySha256.trim() } : {}),
    ...(material.mcpEventsVerificationGeneration?.trim() ? { mcpEventsVerificationGeneration: material.mcpEventsVerificationGeneration.trim() } : {}),
    ...(material.mcpEventsProtocolVersion?.trim() ? { mcpEventsProtocolVersion: material.mcpEventsProtocolVersion.trim() } : {}),
  };
  return Object.fromEntries(
    Object.entries(raw)
      .filter(([, value]) => value !== undefined && value !== null && value !== "")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, String(v)]),
  );
}

export function deriveWebUiSubjectFingerprint(material: WebUiSubjectMaterial): string {
  return subjectFingerprint("webui_round_trip", normalizeWebUiSubjectMaterial(material));
}

/** Human-control approval qualification binds to the server build, Workspace
 * App artifact build, MCP tool surface, and browser profile/auth revision so
 * an App rebuild or browser re-auth invalidates old receipts. */
export function deriveApprovalSubjectFingerprint(input: {
  buildId: string;
  toolSurfaceVersion: string;
  workspaceAppBuildId?: string;
  browserAuthRevision?: string;
}): string {
  return subjectFingerprint("workspace_app_human_control", {
    buildId: input.buildId,
    toolSurfaceVersion: input.toolSurfaceVersion,
    workspaceAppBuildId: input.workspaceAppBuildId,
    browserAuthRevision: input.browserAuthRevision,
  });
}

/** Native-surface qualification binds to the server build, MCP tool surface,
 * and advertised protocol/schema versions so protocol or projector changes
 * invalidate prior receipts. */
export function deriveNativePersistentReviewSubjectFingerprint(input: {
  buildId: string;
  toolSurfaceVersion: string;
  transport?: string;
}): string {
  return subjectFingerprint("persistent_review_loop", {
    buildId: input.buildId,
    toolSurfaceVersion: input.toolSurfaceVersion,
    transport: input.transport ?? "native_mcp_acp",
  });
}

export function deriveNativeSurfaceSubjectFingerprint(input: {
  buildId: string;
  toolSurfaceVersion: string;
  protocolVersion?: number;
  surfaceActionSchemaVersion?: number;
  hostActionSchemaVersion?: number;
}): string {
  return subjectFingerprint("native_surface_round_trip", {
    buildId: input.buildId,
    toolSurfaceVersion: input.toolSurfaceVersion,
    protocolVersion: input.protocolVersion ?? 1,
    surfaceActionSchemaVersion: input.surfaceActionSchemaVersion ?? 2,
    hostActionSchemaVersion: input.hostActionSchemaVersion ?? 3,
  });
}

export type ReviewedTaskExecutionMode = "direct_reviewer" | "webui_supervised";

export function deriveAgentSubjectFingerprint(
  kind: "reviewed_task_real_agent" | "worker_cancellation" | "worker_handoff" | "agent_message_round_trip",
  input: {
    buildId: string;
    agentId?: string;
    agentGeneration?: string;
    runtimeGeneration?: string;
    provider?: string;
    model?: string;
    providerConfigSha256?: string;
    /** Only used for `reviewed_task_real_agent` to distinguish direct-reviewer
     * qualification from genuine browser-supervised (`webui_supervised`) qualification. */
    executionMode?: ReviewedTaskExecutionMode;
    reviewerProvider?: string;
    deliveryTransport?: string;
    settlementMode?: "reviewer_only" | "delivery_scoped_client";
    authenticatedReturnPathPrincipal?: string;
    connectorIdentity?: string;
  },
): string {
  const isWebUiSupervised = kind === "reviewed_task_real_agent" && input.executionMode === "webui_supervised";
  return subjectFingerprint(kind, {
    buildId: input.buildId,
    agentRegistrationId: input.agentId,
    agentGeneration: input.agentGeneration,
    runtimeGeneration: input.runtimeGeneration,
    provider: input.provider,
    model: input.model,
    providerConfigSha256: input.providerConfigSha256,
    ...(isWebUiSupervised ? {
      executionMode: "webui_supervised",
      reviewerProvider: input.reviewerProvider?.trim().toLowerCase() || "chatgpt",
      deliveryTransport: input.deliveryTransport?.trim() || "native_cdp",
      settlementMode: input.settlementMode ?? "delivery_scoped_client",
      authenticatedReturnPathPrincipal: input.authenticatedReturnPathPrincipal?.trim() || undefined,
      connectorIdentity: input.connectorIdentity?.trim() || undefined,
    } : {}),
  });
}

/** Handoff qualification binds BOTH source and destination current environment
 * identities (agentId + generation/provider/model/config) plus the handoff
 * contract version — never ephemeral per-run hashes from the receipt itself. */
export function deriveHandoffSubjectFingerprint(input: {
  buildId: string;
  sourceAgentId?: string;
  sourceAgentGeneration?: string;
  sourceRuntimeGeneration?: string;
  sourceProvider?: string;
  sourceModel?: string;
  sourceProviderConfigSha256?: string;
  destinationAgentId?: string;
  destinationAgentGeneration?: string;
  destinationRuntimeGeneration?: string;
  destinationProvider?: string;
  destinationModel?: string;
  destinationProviderConfigSha256?: string;
  handoffContractVersion?: string;
}): string {
  return subjectFingerprint("worker_handoff", {
    buildId: input.buildId,
    sourceAgentId: input.sourceAgentId,
    sourceAgentGeneration: input.sourceAgentGeneration,
    sourceRuntimeGeneration: input.sourceRuntimeGeneration,
    sourceProvider: input.sourceProvider,
    sourceModel: input.sourceModel,
    sourceProviderConfigSha256: input.sourceProviderConfigSha256,
    destinationAgentId: input.destinationAgentId,
    destinationAgentGeneration: input.destinationAgentGeneration,
    destinationRuntimeGeneration: input.destinationRuntimeGeneration,
    destinationProvider: input.destinationProvider,
    destinationModel: input.destinationModel,
    destinationProviderConfigSha256: input.destinationProviderConfigSha256,
    handoffContractVersion: input.handoffContractVersion ?? "v1",
  });
}

/** Derive the current WebUI subject material from live SQLite tables. When
 * `workspaceSessionId` is supplied, resolves that exact workspace's Project
 * binding rather than the globally most recently updated binding. */
/** Derive the current WebUI subject material from live SQLite tables.
 *
 * Resolution order (P2 #14 — binding-first, never arbitrary latest profile):
 *   1. Resolve `workspaceProjectId` from `workspaceSessionId` when supplied.
 *   2. Resolve eligible non-tombstoned `webui_project_bindings` for `provider`
 *      (scoped by `workspaceProjectId` and/or `configuredProfileId` when known).
 *      If multiple bindings match without disambiguating scope, mark binding/profile
 *      ambiguous rather than picking by `updated_at`.
 *   3. Derive `browserProfileId` from `configuredProfileId` or the uniquely
 *      resolved binding (falling back to a unique profile only when no binding
 *      exists).
 *   4. Resolve `browserAuthRevision` from `review_browser_provider_auth` for
 *      `(browserProfileId, provider)` (with legacy `review_browser_profiles`
 *      fallback for `chatgpt` only). */
export const EXTERNAL_REVIEWER_TRANSPORT_VERSION = "external-reviewer-transport:v2";

export function computeExternalReviewerCatalogFingerprint(toolNames: Iterable<string>): string {
  const sorted = [...new Set(toolNames)].sort();
  return createHash("sha256")
    .update(JSON.stringify({ version: 2, tools: sorted }))
    .digest("hex")
    .slice(0, 16);
}

export function readCurrentWebUiSubjectMaterial(
  sqlite: Database.Database,
  input: {
    buildId: string;
    toolSurfaceVersion: string;
    provider?: string;
    conversationMode?: "isolated_review" | "isolated_invocation" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation";
    settlementMode?: "reviewer_only" | "delivery_scoped_client";
    returnPathPrincipalId?: string;
    connectorIdentity?: string;
    configuredProfileId?: string;
    workspaceSessionId?: string;
    enrollmentId?: string;
    stateDir?: string;
    invocationMode?: string;
    transportVersion?: string;
    enrollmentGeneration?: number;
    reviewerCatalogFingerprint?: string;
  },
): WebUiSubjectMaterial {
  const provider = input.provider?.trim().toLowerCase() || "chatgpt";
  let browserProfileId = input.configuredProfileId?.trim() || undefined;
  let webuiProjectBindingId: string | undefined;
  let webuiProjectBindingRevision: string | undefined;
  let managedContextSha256: string | undefined;
  let ambiguousBinding = false;

  try {
    let workspaceProjectId: string | undefined;
    if (input.workspaceSessionId) {
      const wsRow = sqlite.prepare("select project_id from workspace_sessions where id = ? limit 1")
        .get(input.workspaceSessionId) as { project_id?: string | null } | undefined;
      workspaceProjectId = wsRow?.project_id ?? undefined;
    }

    type BindingRow = {
      id: string;
      browser_profile_id: string;
      revision?: number;
      context_policy_sha256?: string;
    };
    const rows: BindingRow[] = workspaceProjectId && browserProfileId
      ? (sqlite.prepare(`
          select id, browser_profile_id, revision, context_policy_sha256
            from webui_project_bindings
           where workspace_project_id = ? and browser_profile_id = ? and provider = ? and status not in ('detached', 'superseded')
           order by updated_at desc
        `).all(workspaceProjectId, browserProfileId, provider) as BindingRow[])
      : workspaceProjectId
        ? (sqlite.prepare(`
            select id, browser_profile_id, revision, context_policy_sha256
              from webui_project_bindings
             where workspace_project_id = ? and provider = ? and status not in ('detached', 'superseded')
             order by updated_at desc
          `).all(workspaceProjectId, provider) as BindingRow[])
        : browserProfileId
          ? (sqlite.prepare(`
              select id, browser_profile_id, revision, context_policy_sha256
                from webui_project_bindings
               where browser_profile_id = ? and provider = ? and status not in ('detached', 'superseded')
               order by updated_at desc
            `).all(browserProfileId, provider) as BindingRow[])
          : (sqlite.prepare(`
              select id, browser_profile_id, revision, context_policy_sha256
                from webui_project_bindings
               where provider = ? and status not in ('detached', 'superseded')
               order by updated_at desc
            `).all(provider) as BindingRow[]);

    if (rows.length === 1) {
      const binding = rows[0]!;
      webuiProjectBindingId = binding.id;
      webuiProjectBindingRevision = String(binding.revision ?? 1);
      managedContextSha256 = binding.context_policy_sha256 ?? undefined;
      if (!browserProfileId) {
        browserProfileId = binding.browser_profile_id;
      }
    } else if (rows.length > 1) {
      ambiguousBinding = true;
      webuiProjectBindingId = "ambiguous";
    }
  } catch {
    // Table may not exist in minimal test fixtures.
  }

  let browserAuthRevision: string | undefined;
  try {
    if (!browserProfileId && !ambiguousBinding) {
      // Only fall back to profile table when no binding resolved a profile and
      // only if there is a unique profile (or unique authenticated profile for provider).
      let resolvedFromProviderAuth = false;
      try {
        const providerProfiles = sqlite.prepare(
          "select profile_id, auth_revision from review_browser_provider_auth where provider = ?",
        ).all(provider) as Array<{ profile_id: string; auth_revision?: number }>;
        if (providerProfiles.length === 1) {
          browserProfileId = providerProfiles[0]!.profile_id;
          browserAuthRevision = String(providerProfiles[0]!.auth_revision ?? 1);
          resolvedFromProviderAuth = true;
        } else if (providerProfiles.length > 1) {
          browserProfileId = "ambiguous";
          resolvedFromProviderAuth = true;
        }
      } catch {
        // review_browser_provider_auth may not exist in minimal fixtures.
      }
      if (!resolvedFromProviderAuth) {
        const profiles = sqlite.prepare(
          "select id, auth_revision from review_browser_profiles order by updated_at desc",
        ).all() as Array<{ id: string; auth_revision?: number }>;
        if (profiles.length === 1) {
          browserProfileId = profiles[0]!.id;
          if (provider === "chatgpt") {
            browserAuthRevision = String(profiles[0]!.auth_revision ?? 1);
          }
        } else if (profiles.length > 1) {
          browserProfileId = "ambiguous";
        }
      }
    }

    if (browserProfileId && browserProfileId !== "ambiguous") {
      const profile = sqlite.prepare(
        "select id, auth_revision from review_browser_profiles where id = ? limit 1",
      ).get(browserProfileId) as { id: string; auth_revision?: number } | undefined;
      if (profile) {
        browserProfileId = profile.id;
        if (provider === "chatgpt") {
          browserAuthRevision = String(profile.auth_revision ?? 1);
        }
        try {
          const providerAuth = sqlite.prepare(
            "select auth_revision from review_browser_provider_auth where profile_id = ? and provider = ? limit 1",
          ).get(browserProfileId, provider) as { auth_revision?: number } | undefined;
          if (providerAuth && typeof providerAuth.auth_revision === "number") {
            browserAuthRevision = String(providerAuth.auth_revision);
          } else if (provider !== "chatgpt") {
            browserAuthRevision = undefined;
          }
        } catch {
          // review_browser_provider_auth may not exist in older/minimal test fixtures.
        }
      }
    }
  } catch {
    // Table may not exist in minimal test fixtures.
  }

  const effectiveSettlementMode = input.settlementMode;
  let effectiveReturnPathPrincipalId = input.returnPathPrincipalId?.trim() || undefined;
  let effectiveConnectorIdentity = input.connectorIdentity?.trim() || undefined;
  let effectiveInvocationMode = input.invocationMode?.trim() || undefined;
  let effectiveTransportVersion = input.transportVersion?.trim() || undefined;
  let effectiveEnrollmentId = input.enrollmentId?.trim() || undefined;
  let effectiveEnrollmentGeneration = input.enrollmentGeneration;
  let effectiveCredentialGeneration: number | undefined;
  let effectiveTransportConfigId: string | undefined;
  let effectiveTransportConfigRevision: string | undefined;
  let effectiveTransportCredentialRefId: string | undefined;
  let effectiveTransportCredentialGeneration: number | undefined;
  let effectiveCatalogFingerprint = input.reviewerCatalogFingerprint?.trim() || undefined;
  let effectiveCloudEgressPolicyVersion: string | undefined;
  let effectiveProvider = provider;

  // K-WAKE-R2-020, R4-022, R5-013, R5-016 & R5-017: Populate authoritative live
  // external reviewer installation identity (including scoped outbound credential
  // generation and canonical catalog descriptor fingerprint). Authoritative DB
  // values ALWAYS take precedence over caller-supplied overrides.
  if (effectiveEnrollmentId) {
    effectiveCloudEgressPolicyVersion = CLOUD_EGRESS_POLICY_VERSION;
    try {
      const enr = sqlite.prepare(`
        select provider, invocation_mode, transport, generation, credential_generation,
               transport_config_id, reviewer_principal_id, connector_identity
          from external_reviewer_enrollments
         where id = ?
         limit 1
      `).get(effectiveEnrollmentId) as {
        provider?: string;
        invocation_mode?: string;
        transport?: string;
        generation?: number;
        credential_generation?: number;
        transport_config_id?: string | null;
        reviewer_principal_id?: string;
        connector_identity?: string;
      } | undefined;
      if (enr) {
        effectiveProvider = enr.provider?.trim().toLowerCase() || effectiveProvider;
        effectiveInvocationMode = enr.invocation_mode ?? effectiveInvocationMode;
        effectiveTransportVersion = `${enr.transport ?? "external"}:${EXTERNAL_REVIEWER_TRANSPORT_VERSION}`;
        effectiveEnrollmentGeneration = enr.generation;
        effectiveCredentialGeneration = enr.credential_generation;
        effectiveReturnPathPrincipalId = enr.reviewer_principal_id ?? effectiveReturnPathPrincipalId;
        effectiveConnectorIdentity = enr.connector_identity ?? effectiveConnectorIdentity;
        if (enr.transport_config_id) {
          effectiveTransportConfigId = enr.transport_config_id;
          try {
            const cfgRow = sqlite.prepare(
              "select updated_at as updatedAt, status, config_json as configJson from reviewer_transport_configs where id = ? limit 1",
            ).get(enr.transport_config_id) as { updatedAt?: string; status?: string; configJson?: string } | undefined;
            if (cfgRow?.updatedAt) {
              effectiveTransportConfigRevision = `${cfgRow.status ?? "active"}:${cfgRow.updatedAt}`;
            }
            if (cfgRow?.configJson && input.stateDir) {
              const parsedCfg = JSON.parse(cfgRow.configJson) as { kind?: string; credentialRef?: string };
              if (parsedCfg.kind === "https_webhook" && parsedCfg.credentialRef) {
                effectiveTransportCredentialRefId = parsedCfg.credentialRef;
                const ref = new ScopedTransportCredentialStore(input.stateDir).getReference(parsedCfg.credentialRef);
                if (ref) effectiveTransportCredentialGeneration = ref.generation;
              }
            }
          } catch { /* minimal fixture */ }
        }
      }
    } catch {
      // Minimal test fixture without external_reviewer_enrollments table.
    }
    // K-WAKE-R5-016 & K-WAKE-R6-014: Authoritative runtime catalog descriptor
    // fingerprint ALWAYS takes precedence over caller-supplied values.
    effectiveCatalogFingerprint = computeCanonicalExternalReviewerCatalogFingerprint();
  } else if (effectiveInvocationMode && !effectiveTransportVersion) {
    effectiveTransportVersion = `${effectiveInvocationMode}:${EXTERNAL_REVIEWER_TRANSPORT_VERSION}`;
  }

  return {
    buildId: input.buildId,
    toolSurfaceVersion: input.toolSurfaceVersion,
    provider: effectiveProvider,
    ...(input.conversationMode ? { conversationMode: input.conversationMode } : {}),
    ...(effectiveSettlementMode ? { settlementMode: effectiveSettlementMode } : {}),
    ...(effectiveReturnPathPrincipalId ? { returnPathPrincipalId: effectiveReturnPathPrincipalId } : {}),
    ...(effectiveConnectorIdentity ? { connectorIdentity: effectiveConnectorIdentity } : {}),
    ...(effectiveEnrollmentId ? { enrollmentId: effectiveEnrollmentId } : {}),
    ...(effectiveInvocationMode ? { invocationMode: effectiveInvocationMode } : {}),
    ...(effectiveTransportVersion ? { transportVersion: effectiveTransportVersion } : {}),
    ...(effectiveEnrollmentGeneration !== undefined ? { enrollmentGeneration: effectiveEnrollmentGeneration } : {}),
    ...(effectiveCredentialGeneration !== undefined ? { credentialGeneration: effectiveCredentialGeneration } : {}),
    ...(effectiveTransportConfigId ? { transportConfigId: effectiveTransportConfigId } : {}),
    ...(effectiveTransportConfigRevision ? { transportConfigRevision: effectiveTransportConfigRevision } : {}),
    ...(effectiveTransportCredentialRefId ? { transportCredentialRefId: effectiveTransportCredentialRefId } : {}),
    ...(effectiveTransportCredentialGeneration !== undefined ? { transportCredentialGeneration: effectiveTransportCredentialGeneration } : {}),
    ...(effectiveCatalogFingerprint ? { reviewerCatalogFingerprint: effectiveCatalogFingerprint } : {}),
    ...(effectiveCloudEgressPolicyVersion ? { cloudEgressPolicyVersion: effectiveCloudEgressPolicyVersion } : {}),
    browserProfileId,
    browserAuthRevision,
    webuiProjectBindingId,
    webuiProjectBindingRevision,
    managedContextSha256,
  };
}

/**
 * K-WAKE-R5-017: Fail-closed external reviewer qualification subject resolver.
 * Never returns partial or unresolved external installation identity.
 */
export function resolveExternalReviewerQualificationSubject(
  sqlite: Database.Database,
  input: {
    buildId: string;
    toolSurfaceVersion: string;
    enrollmentId: string;
    stateDir?: string;
    protocol?: string;
    subscriptionId?: string;
    now?: Date;
  },
):
  | { ok: true; subject: WebUiSubjectMaterial; fingerprint: string }
  | { ok: false; code: "qualification_subject_unresolved"; missingFields: string[] } {
  const now = input.now ?? new Date();
  const material = readCurrentWebUiSubjectMaterial(sqlite, {
    buildId: input.buildId,
    toolSurfaceVersion: input.toolSurfaceVersion,
    enrollmentId: input.enrollmentId,
    stateDir: input.stateDir,
  });
  const missingFields: string[] = [];
  if (!material.enrollmentId) missingFields.push("enrollmentId");
  if (material.enrollmentGeneration === undefined) missingFields.push("enrollmentGeneration");
  if (material.credentialGeneration === undefined) missingFields.push("credentialGeneration");
  if (!material.invocationMode) missingFields.push("invocationMode");
  if (!material.transportVersion) missingFields.push("transportVersion");
  if (!material.returnPathPrincipalId) missingFields.push("returnPathPrincipalId");
  if (!material.connectorIdentity) missingFields.push("connectorIdentity");
  if (!material.reviewerCatalogFingerprint) missingFields.push("reviewerCatalogFingerprint");
  if (!material.cloudEgressPolicyVersion) missingFields.push("cloudEgressPolicyVersion");
  if (missingFields.length > 0) {
    return { ok: false, code: "qualification_subject_unresolved", missingFields };
  }
  let mcpEventsIdentity: {
    mcpEventsSubscriptionId: string;
    mcpEventsCallbackIdentitySha256: string;
    mcpEventsVerificationGeneration: string;
    mcpEventsProtocolVersion: string;
  } | undefined;
  // K-WAKE-R6-013 & K-WAKE-R7-010: Enforce enrollment liveness, expiration, AND
  // transport-specific mandatory identity (including MCP Events subscription identity)!
  try {
    const enr = sqlite.prepare(
      "select status, transport, expires_at as expiresAt from external_reviewer_enrollments where id = ? limit 1",
    ).get(input.enrollmentId) as { status?: string; transport?: string; expiresAt?: string | null } | undefined;
    if (!enr || enr.status !== "active") {
      return { ok: false, code: "qualification_subject_unresolved", missingFields: ["enrollment.active"] };
    }
    if (enr.expiresAt && Number.isFinite(Date.parse(enr.expiresAt)) && now.getTime() >= Date.parse(enr.expiresAt)) {
      return { ok: false, code: "qualification_subject_unresolved", missingFields: ["enrollment.unexpired"] };
    }
    if (enr.transport === "https_webhook") {
      if (!material.transportConfigId) missingFields.push("transportConfigId");
      if (!material.transportConfigRevision || !material.transportConfigRevision.startsWith("active:")) missingFields.push("transportConfigRevision.active");
      if (!material.transportCredentialRefId) missingFields.push("transportCredentialRefId");
      if (material.transportCredentialGeneration === undefined) missingFields.push("transportCredentialGeneration");
    } else if (enr.transport === "email_relay") {
      if (!material.transportConfigId) missingFields.push("transportConfigId");
      if (!material.transportConfigRevision || !material.transportConfigRevision.startsWith("active:")) missingFields.push("transportConfigRevision.active");
    } else if (enr.transport === "mcp_events") {
      const sub = (input.subscriptionId?.trim()
        ? sqlite.prepare(
            "select id, callback_url as callbackUrl, verified_at as verifiedAt, updated_at as updatedAt, expires_at as expiresAt from reviewer_event_subscriptions where id = ? and enrollment_id = ? and status = 'active' and verified_at is not null limit 1",
          ).get(input.subscriptionId.trim(), input.enrollmentId)
        : sqlite.prepare(
            "select id, callback_url as callbackUrl, verified_at as verifiedAt, updated_at as updatedAt, expires_at as expiresAt from reviewer_event_subscriptions where enrollment_id = ? and status = 'active' and verified_at is not null order by verified_at desc, id desc limit 1",
          ).get(input.enrollmentId)) as {
            id?: string;
            callbackUrl?: string;
            verifiedAt?: string | null;
            updatedAt?: string;
            expiresAt?: string | null;
          } | undefined;
      if (!sub?.id || !sub.callbackUrl || !sub.verifiedAt) {
        missingFields.push("mcpEvents.verifiedActiveSubscription");
      } else if (sub.expiresAt && Number.isFinite(Date.parse(sub.expiresAt)) && now.getTime() >= Date.parse(sub.expiresAt)) {
        missingFields.push("mcpEvents.subscriptionUnexpired");
      } else {
        mcpEventsIdentity = {
          mcpEventsSubscriptionId: sub.id,
          mcpEventsCallbackIdentitySha256: createHash("sha256").update(sub.callbackUrl).digest("hex"),
          mcpEventsVerificationGeneration: createHash("sha256").update(`${sub.verifiedAt}:${sub.updatedAt ?? ""}`).digest("hex").slice(0, 16),
          mcpEventsProtocolVersion: "mcp-events:v1",
        };
      }
    }
    if (missingFields.length > 0) {
      return { ok: false, code: "qualification_subject_unresolved", missingFields };
    }
  } catch {
    return { ok: false, code: "qualification_subject_unresolved", missingFields: ["enrollment.store"] };
  }
  const effectiveProtocol = input.protocol?.trim() || "kontrol.review-browser-prompt.v1";
  const withProtocol: WebUiSubjectMaterial = {
    ...material,
    protocol: effectiveProtocol,
    ...(mcpEventsIdentity ?? {}),
  };
  return {
    ok: true,
    subject: withProtocol,
    fingerprint: deriveWebUiSubjectFingerprint(withProtocol),
  };
}

/** Readiness facts must never be described as qualification facts. */
export function qualificationState(ready: boolean, qualified: boolean): "ready_unqualified" | "qualified" | "unready" {
  if (qualified) return "qualified";
  return ready ? "ready_unqualified" : "unready";
}
