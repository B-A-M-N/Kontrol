/**
 * Canonical Durable Protocol Qualification Lifecycle Coordinator
 * (Q-001..Q-011, R-002, Section 14).
 *
 * Composes `admission-phases.ts`, `fixture-cleanup.ts`, `run-store.ts`,
 * `settlement-evidence.ts`, and `state-projection.ts`.
 */
import type { BridgeConfig } from "../../bridge/context.js";
import { inspectDatabaseSchemaContract, LATEST_SCHEMA_VERSION } from "../../db/migrations.js";
import { checkQualificationWindowDispatchAdmission } from "../../deployment/qualification-window.js";
import { mcpOwnerContextId } from "../../mcp/owner-context.js";
import { readMcpToolSurface } from "../../mcp/tool-names.js";
import { resolveDefaultConversationMode } from "../../review-routing/defaults.js";
import { readBuildIdentity } from "../../runtime-identity.js";
import { resolveReviewContextForWorkspace } from "../../webui-projects/resolver.js";
import type { WebUiConversationMode } from "../../webui-projects/types.js";
import { validateRouteProjectBinding } from "../../webui-projects/validation.js";
import { deriveWebUiSubjectFingerprint, readCurrentWebUiSubjectMaterial } from "../runtime-qualification.js";
import {
  authorizeQualificationAccess,
  completeQualificationAdmissionPhases,
  computeQualificationRequestFingerprint,
  type AdmitProtocolQualificationArgs,
} from "./admission-phases.js";
import {
  cleanupRegisteredQualificationFixture,
  retryPendingQualificationFixtureCleanups,
  type FixtureCleanupResult,
} from "./fixture-cleanup.js";
import { createQualificationRunStore } from "./run-store.js";
import type { CallerQualificationExpectations } from "./settlement-evidence.js";
import { projectQualificationRun } from "./state-projection.js";
import type { WebUiQualificationRun } from "./types.js";

export { computeQualificationRequestFingerprint, type AdmitProtocolQualificationArgs } from "./admission-phases.js";

export function createProtocolQualificationLifecycle(config: BridgeConfig, buildMetaPath: string) {
  function readLiveIdentity() {
    const buildMeta = readBuildIdentity(buildMetaPath);
    const buildId = buildMeta.buildId ?? process.env.KONTROL_BUILD_ID ?? "unknown";
    const toolSurfaceVersion = readMcpToolSurface().version;
    return {
      buildId,
      workspaceAppBuildId: buildMeta.workspaceAppBuildId,
      candidateContentSha256: buildMeta.contentSha256,
      toolSurfaceVersion,
    };
  }

  function readLiveSchemaStatus(buildId: string) {
    if (!config.db) {
      return { schemaVersion: LATEST_SCHEMA_VERSION, schemaContractOk: false, schemaContractDetail: "database unavailable" };
    }
    const contract = inspectDatabaseSchemaContract(config.db.sqlite, { deployedBuildId: buildId });
    return {
      schemaVersion: contract.appliedVersion ?? 0,
      schemaContractOk: contract.ok,
      ...(!contract.ok ? {
        schemaContractDetail: `applied=${contract.appliedVersion} expected=${contract.expectedVersion} missing=${contract.missing.length}`,
      } : {}),
    };
  }

  function cleanupRegisteredFixture(qualificationId: string, hasRoute = true): FixtureCleanupResult {
    if (!config.db) {
      return { ok: false, lifecycle: "cleanup_pending", cleanupErrors: ["Database unavailable."] };
    }
    return cleanupRegisteredQualificationFixture(
      {
        db: config.db,
        workSessions: config.workSessions,
        reviewRoutes: config.reviewRoutes,
        reviewThreads: config.reviewThreads,
      },
      qualificationId,
      { hasRoute },
    );
  }

  function retryFixtureCleanup(
    qualificationId: string,
  ): { ok: true; cleanup: FixtureCleanupResult; run?: WebUiQualificationRun } | { ok: false; error: string } {
    if (!config.db) return { ok: false, error: "Database unavailable." };
    const runStore = createQualificationRunStore(config.db);
    const record = runStore.get(qualificationId);
    if (!record) return { ok: false, error: `Unknown or non-fixture WebUI qualification run: ${qualificationId}.` };
    const authz = authorizeQualificationAccess(config, record, "retry_cleanup");
    if (!authz.ok) return authz;
    const cleanup = cleanupRegisteredFixture(qualificationId, true);
    const run = inspectRun(qualificationId);
    return { ok: true, cleanup, run };
  }

  function retryAllPendingCleanups() {
    if (!config.db) return { attempted: 0, cleaned: 0, remainingPending: 0 };
    return retryPendingQualificationFixtureCleanups({
      db: config.db,
      workSessions: config.workSessions,
      reviewRoutes: config.reviewRoutes,
      reviewThreads: config.reviewThreads,
    });
  }

  function inspectRun(
    qualificationId: string,
    expected?: CallerQualificationExpectations,
  ): WebUiQualificationRun | undefined {
    const res = inspectRunAuthorized(qualificationId, expected);
    return res.ok ? res.run : undefined;
  }

  function inspectRunAuthorized(
    qualificationId: string,
    expected?: CallerQualificationExpectations,
  ): { ok: true; run: WebUiQualificationRun } | { ok: false; error: string } {
    if (!config.db) return { ok: false, error: "Database unavailable." };
    const runStore = createQualificationRunStore(config.db);
    const record = runStore.get(qualificationId);
    if (!record) return { ok: false, error: `Unknown or non-fixture WebUI qualification run: ${qualificationId}.` };
    const authz = authorizeQualificationAccess(config, record, "inspect");
    if (!authz.ok) return authz;
    const { buildId, toolSurfaceVersion } = readLiveIdentity();
    const run = projectQualificationRun(
      {
        db: config.db,
        workSessions: config.workSessions,
        liveBuildId: buildId,
        liveToolSurfaceVersion: toolSurfaceVersion,
      },
      qualificationId,
      expected,
    );
    if (!run) return { ok: false, error: `Unable to project qualification run ${qualificationId}.` };
    return { ok: true, run };
  }

  async function admitRun(
    args: AdmitProtocolQualificationArgs,
  ): Promise<{ ok: true; run: WebUiQualificationRun; idempotentReplay?: boolean } | { ok: false; error: string }> {
    const qualificationKind = args.protocol === "kontrol.human-approval-notice.v1" ? "workspace_app_human_control" : "webui_round_trip";
    const windowAdmission = checkQualificationWindowDispatchAdmission({
      stateDir: config.serverConfig?.stateDir, db: config.db, serverConfig: config.serverConfig, buildMetaPath, qualificationKind, isAutonomous: false,
    });
    if (!windowAdmission.allowed) return { ok: false, error: windowAdmission.reason ?? "WebUI qualification run is blocked by the qualification window state." };
    if (!config.db || !config.reviewRoutes || !config.reviewThreads || !config.dispatchOutbox) {
      return { ok: false, error: "WebUI review-thread broker is unavailable on this server." };
    }
    const ownerPrincipalId = config.connectionContext?.authenticatedPrincipalId ?? config.principalId ?? "reviewer";
    const runStore = createQualificationRunStore(config.db);
    const requestFingerprint = computeQualificationRequestFingerprint(args);

    const mutationKey = args.clientMutationId?.trim() || undefined;
    const existingByMutation = mutationKey
      ? runStore.findByClientMutationId(ownerPrincipalId, mutationKey)
      : undefined;
    if (existingByMutation) {
      if (
        (existingByMutation.requestFingerprint && existingByMutation.requestFingerprint !== requestFingerprint)
        || (existingByMutation.protocol && existingByMutation.protocol !== args.protocol)
        || existingByMutation.workspaceSessionId !== args.workspaceId.trim()
      ) {
        return {
          ok: false,
          error: `idempotency_conflict: clientMutationId "${mutationKey}" was already bound to a different qualification request fingerprint.`,
        };
      }
      if (existingByMutation.admissionPhase === "active") {
        const projected = inspectRun(existingByMutation.qualificationId, {
          protocol: args.protocol,
          returnPathPrincipalId: args.returnPathPrincipalId,
          connectorIdentity: args.connectorIdentity,
        });
        if (projected) return { ok: true, run: projected, idempotentReplay: true };
      }
      const ownerContextId = (config.connectionContext ? mcpOwnerContextId(config.connectionContext) : undefined)
        ?? `v2:principal:${ownerPrincipalId}|transport:qualify`;
      const resumed = await completeQualificationAdmissionPhases(
        config,
        existingByMutation,
        {
          ownerPrincipalId,
          ownerContextId,
          protocol: existingByMutation.protocol ?? args.protocol,
          workspaceId: existingByMutation.workspaceSessionId,
          effectiveProvider: existingByMutation.provider ?? args.provider ?? "chatgpt",
          effectiveProfileId: existingByMutation.browserProfileId ?? args.profileId ?? "",
          effectiveConversationMode: existingByMutation.conversationMode ?? args.conversationMode ?? "isolated_review",
          effectiveSettlementMode: existingByMutation.settlementMode ?? args.settlementMode ?? "delivery_scoped_client",
          requestedReturnPathPrincipalId: existingByMutation.expectedReturnPathPrincipalId,
          requestedConnectorIdentity: existingByMutation.expectedConnectorIdentity,
          verifiedBindingId: args.projectBindingId,
          verifiedBindingRevision: args.projectBindingRevision,
        },
        { cleanupFixture: cleanupRegisteredFixture, inspectRun },
      );
      if (!resumed.ok) return resumed;
      return { ok: true, run: resumed.run, idempotentReplay: true };
    }

    const { buildId, toolSurfaceVersion } = readLiveIdentity();
    const schemaStatus = readLiveSchemaStatus(buildId);
    if (!schemaStatus.schemaContractOk) {
      return {
        ok: false,
        error: `Refusing WebUI qualification: live database schema contract is invalid (${schemaStatus.schemaContractDetail ?? "unknown"}).`,
      };
    }

    let effectiveProfileId = args.profileId;
    let effectiveProvider = args.provider?.trim().toLowerCase() || undefined;
    let verifiedBindingId: string | undefined;
    let verifiedBindingRevision: number | undefined;

    if (!args.projectBindingId) {
      const canonical = resolveReviewContextForWorkspace({
        database: config.db,
        workspaceSessionId: args.workspaceId,
        requestedProvider: effectiveProvider,
        requestedTransport: "native_cdp",
        actingPrincipalId: ownerPrincipalId,
        requireVerifiedIsolation: true,
        requirePrivateSharing: true,
      });
      if (!canonical.ok) {
        if (canonical.code !== "workspace_session_not_found" && canonical.code !== "workspace_project_missing") {
          return { ok: false, error: `WebUI Project resolution failed (${canonical.code}): ${canonical.message}` };
        }
      } else if (canonical.context.hasExistingVerifiedBinding) {
        verifiedBindingId = canonical.context.webuiProjectBindingId;
        verifiedBindingRevision = canonical.context.webuiProjectBindingRevision;
        effectiveProfileId = effectiveProfileId ?? canonical.context.browserProfileId;
        effectiveProvider = effectiveProvider ?? canonical.context.provider;
      }
    }

    const resolvedProfile = config.webuiProjectService?.resolveBrowserProfile(effectiveProfileId, {
      requireAuthenticated: true,
      ...(effectiveProvider ? { provider: effectiveProvider } : {}),
    });
    if (!resolvedProfile || !resolvedProfile.ok) {
      return {
        ok: false,
        error: `Authenticated browser profile unavailable for qualification: ${resolvedProfile && !resolvedProfile.ok ? resolvedProfile.message : "missing"}`,
      };
    }
    effectiveProvider = effectiveProvider ?? resolvedProfile.provider ?? "chatgpt";

    if (args.projectBindingId) {
      const wsRow = config.db.sqlite.prepare("select project_id from workspace_sessions where id = ? limit 1")
        .get(args.workspaceId) as { project_id?: string | null } | undefined;
      const bindingCheck = validateRouteProjectBinding({
        database: config.db,
        bindingId: args.projectBindingId,
        expectedBindingRevision: args.projectBindingRevision,
        expectedBrowserProfileId: resolvedProfile.profileId,
        expectedWorkspaceProjectId: wsRow?.project_id ?? undefined,
        requireVerifiedIsolation: true,
      });
      if (!bindingCheck.ok) {
        return { ok: false, error: `WebUI Project binding validation failed (${bindingCheck.code}): ${bindingCheck.message}` };
      }
      verifiedBindingId = bindingCheck.binding.id;
      verifiedBindingRevision = bindingCheck.binding.revision;
      effectiveProvider = bindingCheck.binding.provider;
    }

    const ownerContextId = (config.connectionContext ? mcpOwnerContextId(config.connectionContext) : undefined)
      ?? `v2:principal:${ownerPrincipalId}|transport:qualify`;
    const ws = config.workSessions.create({
      workspaceSessionId: args.workspaceId,
      submittedBy: "webui-qualification",
      title: `WebUI qualification fixture (${args.protocol})`,
      ownerContextId,
      principalId: ownerPrincipalId,
    });

    const effectiveSettlementMode: "reviewer_only" | "delivery_scoped_client" =
      args.settlementMode ?? config.serverConfig?.webuiSettlementMode ?? "delivery_scoped_client";
    const providerCaps = config.webuiProviders?.getCapabilities(effectiveProvider as "chatgpt" | "gemini");
    const effectiveConversationMode: WebUiConversationMode =
      args.conversationMode
      ?? resolveDefaultConversationMode({
        transport: "native_cdp",
        hasProjectBinding: Boolean(verifiedBindingId),
        supportsPersistentSessionThread: Boolean(providerCaps?.supportsPersistentSessionThread ?? true),
      });
    const requestedReturnPathPrincipalId = args.returnPathPrincipalId?.trim() || undefined;
    const requestedConnectorIdentity = args.connectorIdentity?.trim() || undefined;

    const admissionSubject = readCurrentWebUiSubjectMaterial(config.db.sqlite, {
      buildId,
      toolSurfaceVersion,
      provider: effectiveProvider,
      conversationMode: effectiveConversationMode,
      settlementMode: effectiveSettlementMode,
      ...(requestedReturnPathPrincipalId ? { returnPathPrincipalId: requestedReturnPathPrincipalId } : {}),
      ...(requestedConnectorIdentity ? { connectorIdentity: requestedConnectorIdentity } : {}),
      configuredProfileId: resolvedProfile.profileId,
      workspaceSessionId: args.workspaceId,
    });
    const admissionSubjectFingerprint = deriveWebUiSubjectFingerprint(admissionSubject);

    const createdRecord = runStore.create({
      qualificationId: ws.id,
      workSessionId: ws.id,
      workspaceSessionId: args.workspaceId,
      ownerPrincipalId,
      kind: "webui_round_trip",
      protocol: args.protocol,
      clientMutationId: mutationKey,
      requestFingerprint,
      admissionPhase: "fixture_created",
      admissionBuildId: buildId,
      admissionToolSurfaceVersion: toolSurfaceVersion,
      admissionSubjectFingerprint,
      provider: effectiveProvider,
      browserProfileId: resolvedProfile.profileId,
      conversationMode: effectiveConversationMode,
      settlementMode: effectiveSettlementMode,
      expectedReturnPathPrincipalId: requestedReturnPathPrincipalId,
      expectedConnectorIdentity: requestedConnectorIdentity,
    });

    return completeQualificationAdmissionPhases(
      config,
      createdRecord,
      {
        ownerPrincipalId,
        ownerContextId,
        protocol: args.protocol,
        workspaceId: args.workspaceId,
        effectiveProvider,
        effectiveProfileId: resolvedProfile.profileId,
        effectiveConversationMode,
        effectiveSettlementMode,
        requestedReturnPathPrincipalId,
        requestedConnectorIdentity,
        verifiedBindingId,
        verifiedBindingRevision,
      },
      { cleanupFixture: cleanupRegisteredFixture, inspectRun },
    );
  }

  async function awaitRun(
    qualificationId: string,
    waitMs: number,
    expected?: CallerQualificationExpectations,
  ): Promise<WebUiQualificationRun | undefined> {
    const boundedWait = Math.min(Math.max(waitMs, 500), 45_000);
    const deadline = Date.now() + boundedWait;
    let current = inspectRun(qualificationId, expected);
    while (current && Date.now() < deadline) {
      if (["passed", "blocked", "uncertain", "failed", "cancelled"].includes(current.state)) {
        return current;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, Math.min(250, Math.max(25, deadline - Date.now()))));
      current = inspectRun(qualificationId, expected);
    }
    return current;
  }

  function cancelRun(qualificationId: string): { ok: true; run: WebUiQualificationRun } | { ok: false; error: string } {
    if (!config.db) return { ok: false, error: "Database unavailable." };
    const runStore = createQualificationRunStore(config.db);
    const record = runStore.get(qualificationId);
    if (!record) return { ok: false, error: `Unknown or non-fixture WebUI qualification run: ${qualificationId}.` };
    const authz = authorizeQualificationAccess(config, record, "cancel");
    if (!authz.ok) return authz;
    const existing = inspectRun(qualificationId);
    if (!existing) return { ok: false, error: `Unknown or non-fixture WebUI qualification run: ${qualificationId}.` };
    if (existing.executionStatus === "passed") return { ok: true, run: existing };

    runStore.recordOutcome(qualificationId, {
      executionStatus: "cancelled",
      detail: `Qualification ${qualificationId} cancelled by operator.`,
    });
    const cleanup = cleanupRegisteredFixture(qualificationId, Boolean(existing.routeId));
    const cancelled = inspectRun(qualificationId) ?? {
      ...existing,
      state: "cancelled" as const,
      executionStatus: "cancelled" as const,
      fixtureLifecycle: cleanup.lifecycle,
      ...(cleanup.cleanupErrors.length > 0 ? { cleanupErrors: cleanup.cleanupErrors } : {}),
    };
    return { ok: true, run: cancelled };
  }

  function finalizeRun(
    qualificationId: string,
    expected?: CallerQualificationExpectations,
  ): { ok: true; run: WebUiQualificationRun } | { ok: false; run?: WebUiQualificationRun; error: string } {
    if (!config.db) return { ok: false, error: "Database unavailable." };
    const runStore = createQualificationRunStore(config.db);
    const record = runStore.get(qualificationId);
    if (!record) return { ok: false, error: `Unknown or non-fixture WebUI qualification run: ${qualificationId}.` };
    const authz = authorizeQualificationAccess(config, record, "finalize");
    if (!authz.ok) return authz;

    const existing = inspectRun(qualificationId, expected);
    if (!existing) return { ok: false, error: `Unknown or non-fixture WebUI qualification run: ${qualificationId}.` };
    if (existing.state !== "passed") {
      return {
        ok: false,
        run: existing,
        error: `Cannot finalize WebUI qualification ${qualificationId} in state=${existing.state}: ${existing.detail}`,
      };
    }

    const immutablePassed: WebUiQualificationRun = {
      ...existing,
      state: "passed",
      executionStatus: "passed",
    };
    runStore.recordOutcome(qualificationId, {
      executionStatus: "passed",
      detail: existing.detail,
      finalResult: immutablePassed,
      finalized: true,
    });
    if (existing.fixtureLifecycle !== "cleaned") {
      cleanupRegisteredFixture(qualificationId, Boolean(existing.routeId));
    }
    const persisted = inspectRun(qualificationId, expected) ?? immutablePassed;
    return { ok: true, run: persisted };
  }

  return {
    readLiveIdentity,
    readLiveSchemaStatus,
    admitRun,
    inspectRun,
    inspectRunAuthorized,
    awaitRun,
    cancelRun,
    finalizeRun,
    cleanupRegisteredFixture,
    retryFixtureCleanup,
    retryAllPendingCleanups,
  };
}
