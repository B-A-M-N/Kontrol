/**
 * WebUI Project binding orchestration service (P0 / P1).
 *
 * Owns:
 * - Deterministic browser-profile selection with principal ownership & readiness checks (P1.2, P1.15)
 * - CAS-owned crash-safe project provisioning (P0.3)
 * - Two-phase verification_pending -> read-back managed context verification -> active (P0.4)
 * - Strict no-fabrication memory/sharing fail-closed checks (P0.5, P0.6)
 * - Explicit syncProjectContext & reconcileUncertainBinding operator flows (P1.1)
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewBrowserProfiles, reviewBrowserProviderAuth, workspaceProjects } from "../db/schema.js";
import { createDefaultWebUiProviderRegistry } from "../review-browser/provider-registry.js";
import type { WebUiProviderRegistry } from "../review-browser/provider-driver.js";
import {
  computeLocalProjectIncarnation,
  extractManagedProjectContextBlock,
  mergeManagedProjectContext,
  renderManagedProjectContextText,
  safeProjectDisplayName,
} from "./context-policy.js";
import type { WebUiProjectBindingStore } from "./store.js";
import type {
  BrowserProfileResolutionResult,
  WebUiProjectBinding,
  WebUiProjectMemoryMode,
  WebUiProjectProvider,
  WebUiProjectSharingStatus,
} from "./types.js";

export interface ObservedWebUiProject {
  status: "verified_project" | "not_project" | "identity_ambiguous" | "authentication_required";
  projectKey?: string;
  canonicalUrl?: string;
  title?: string;
  memoryMode?: WebUiProjectMemoryMode;
  sharingStatus?: WebUiProjectSharingStatus;
  /** Item #8: Explicit remote creation effect certainty (distinguishes pre-click retryable failure from post-click uncertain). */
  effect?: "not_sent" | "maybe_sent" | "created";
  /** True when the browser adapter crossed the irreversible remote-create boundary. */
  crossedCreateBoundary?: boolean;
  /** Item #6: Locally hashed opaque account ID (never email) when positively observed, or undefined if unverified. */
  accountIdentitySha256?: string;
  accountIdentityAssurance?: "verified" | "unverified";
}

export class WebUiProjectCreationError extends Error {
  constructor(
    readonly effect: "not_sent" | "maybe_sent",
    message: string,
  ) {
    super(message);
    this.name = "WebUiProjectCreationError";
  }
}

export interface ObservedWebUiProjectPolicy extends ObservedWebUiProject {
  instructionsReadable?: boolean;
  instructionsText?: string;
  managedContextSha256?: string;
}

export interface DiscoveredWebUiProjectCandidate extends ObservedWebUiProject {
  instructionsText?: string;
}

export type DiscoverWebUiProjectCandidatesResult =
  | { status: "complete"; candidates: DiscoveredWebUiProjectCandidate[] }
  | { status: "incomplete" | "unavailable"; reason?: string };

export interface WebUiProjectBrowserAdapter {
  inspectTargetProject(input: { profileId: string; provider?: WebUiProjectProvider; targetId?: string }): Promise<ObservedWebUiProject>;
  /**
   * Discover existing remote WebUI Projects before automatic creation so losing
   * local DB state recovers the existing managed Project instead of creating a
   * duplicate.
   */
  discoverProjectCandidates?(input: {
    profileId: string;
    provider?: WebUiProjectProvider;
    suggestedTitle: string;
    workspaceProjectId: string;
  }): Promise<DiscoverWebUiProjectCandidatesResult>;
  createProject?(input: {
    profileId: string;
    provider?: WebUiProjectProvider;
    suggestedTitle: string;
    memoryMode: "project_only";
    managedInstructions: string;
  }): Promise<ObservedWebUiProject>;
  verifyProject?(input: { profileId: string; provider?: WebUiProjectProvider; binding: WebUiProjectBinding }): Promise<ObservedWebUiProject>;
  verifyProjectPolicy?(input: { profileId: string; provider?: WebUiProjectProvider; binding: WebUiProjectBinding }): Promise<ObservedWebUiProjectPolicy>;
  readProjectInstructions?(input: { profileId: string; provider?: WebUiProjectProvider; binding: WebUiProjectBinding }): Promise<string | undefined>;
  writeProjectInstructions?(input: { profileId: string; provider?: WebUiProjectProvider; binding: WebUiProjectBinding; instructions: string }): Promise<void>;
}

export interface WebUiProjectServiceDeps {
  database: DatabaseHandle;
  store: WebUiProjectBindingStore;
  defaultBrowserProfileId?: string;
  browserAdapter?: WebUiProjectBrowserAdapter;
  providers?: Pick<WebUiProviderRegistry, "getCapabilities">;
}

export interface WebUiProjectService {
  readonly hasBrowserAdapter: boolean;
  /** Returns currently active bindings only. */
  listActiveBindings(): WebUiProjectBinding[];
  /** Returns active, provisioning, verification_pending, and uncertain bindings scoped by optional provider/workspaceProjectId for readiness probes. */
  listReadinessRelevantBindings(filter?: {
    provider?: WebUiProjectProvider;
    workspaceProjectId?: string;
  }): WebUiProjectBinding[];
  resolveBrowserProfile(
    requestedProfileId?: string,
    options?: { actingPrincipalId?: string; requireAuthenticated?: boolean; provider?: WebUiProjectProvider },
  ): BrowserProfileResolutionResult;
  verifyLocalAndAuthCurrency(binding: WebUiProjectBinding): {
    ok: true;
    binding: WebUiProjectBinding;
  } | {
    ok: false;
    code: "stale_local_project" | "requires_reverification" | "project_not_active";
    binding: WebUiProjectBinding;
    message: string;
  };
  ensureBinding(input: {
    workspaceProjectId: string;
    browserProfileId?: string;
    provider?: WebUiProjectProvider;
    actingPrincipalId?: string;
    allowCreate?: boolean;
    requireProjectOnlyIsolation?: boolean;
  }): Promise<{ ok: true; binding: WebUiProjectBinding } | { ok: false; code: string; message: string; binding?: WebUiProjectBinding }>;
  attachExistingProject(input: {
    workspaceProjectId: string;
    browserProfileId?: string;
    provider?: WebUiProjectProvider;
    actingPrincipalId?: string;
    targetId?: string;
    allowSharedProject?: boolean;
    requireProjectOnlyIsolation?: boolean;
  }): Promise<{ ok: true; binding: WebUiProjectBinding } | { ok: false; code: string; message: string; binding?: WebUiProjectBinding }>;
  syncProjectContext(input: {
    bindingId: string;
    actingPrincipalId?: string;
  }): Promise<{ ok: true; binding: WebUiProjectBinding } | { ok: false; code: string; message: string; binding?: WebUiProjectBinding }>;
  reconcileUncertainBinding(input: {
    bindingId: string;
    targetId?: string;
    actingPrincipalId?: string;
    allowSharedProject?: boolean;
    requireProjectOnlyIsolation?: boolean;
  }): Promise<{ ok: true; binding: WebUiProjectBinding } | { ok: false; code: string; message: string; binding?: WebUiProjectBinding }>;
  refreshBinding(
    bindingId: string,
    options?: { actingPrincipalId?: string },
  ): Promise<{ ok: true; binding: WebUiProjectBinding } | { ok: false; code: string; message: string }>;
  detachBinding(
    bindingId: string,
    options?: { actingPrincipalId?: string },
  ): { detached: boolean; reason?: string; binding?: WebUiProjectBinding };
}

function checkSharingPolicy(
  sharingStatus: WebUiProjectSharingStatus,
  allowSharedProject?: boolean,
): { ok: true } | { ok: false; code: string; message: string } {
  if (sharingStatus === "private") return { ok: true };
  if (sharingStatus === "shared") {
    if (allowSharedProject === true) return { ok: true };
    return {
      ok: false,
      code: "shared_project_acknowledgement_required",
      message: "Selected WebUI Project is shared; pass allowSharedProject=true to explicitly acknowledge attaching a local repository to a shared project.",
    };
  }
  return {
    ok: false,
    code: "sharing_status_unverified",
    message: "Selected WebUI Project sharing status could not be positively verified as private; refusing to trust unknown sharing state.",
  };
}

function checkIsolationPolicy(
  memoryMode: WebUiProjectMemoryMode,
  requireProjectOnlyIsolation: boolean,
): { ok: true } | { ok: false; code: string; message: string } {
  if (!requireProjectOnlyIsolation) return { ok: true };
  if (memoryMode === "project_only" || memoryMode === "memory_disabled") return { ok: true };
  return {
    ok: false,
    code: "webui_project_memory_not_isolated",
    message: `WebUI Project memory mode is "${memoryMode}"; automatic WebUI supervision requires positively verified project_only isolation.`,
  };
}

export function createWebUiProjectService(deps: WebUiProjectServiceDeps): WebUiProjectService {
  const { database, store, defaultBrowserProfileId, browserAdapter } = deps;
  const providers = deps.providers ?? createDefaultWebUiProviderRegistry();

  function assertProjectPolicySupported(
    provider: WebUiProjectProvider,
  ): { ok: true; provider: WebUiProjectProvider } | { ok: false; code: "provider_project_policy_unsupported"; message: string } {
    const normProvider = (provider?.trim().toLowerCase() || "chatgpt") as WebUiProjectProvider;
    const capabilities = providers.getCapabilities(normProvider);
    if (!capabilities?.supportsProjectPolicy) {
      return {
        ok: false,
        code: "provider_project_policy_unsupported",
        message: `WebUI provider "${normProvider}" does not support verified WebUI Project policy operations.`,
      };
    }
    return { ok: true, provider: normProvider };
  }

  function readProviderAuthAuthority(
    profile: typeof reviewBrowserProfiles.$inferSelect,
    provider: WebUiProjectProvider,
  ): {
    authState: string;
    authRevision: number;
    accountIdentitySha256: string | null;
    accountIdentityAssurance: string;
    hasProviderRow: boolean;
  } {
    const normProvider = (provider || "chatgpt").trim().toLowerCase();
    const row = database.db.select().from(reviewBrowserProviderAuth)
      .where(and(
        eq(reviewBrowserProviderAuth.profileId, profile.id),
        eq(reviewBrowserProviderAuth.provider, normProvider),
      ))
      .get();
    if (row) {
      return {
        authState: row.authState,
        authRevision: row.authRevision,
        accountIdentitySha256: row.accountIdentitySha256,
        accountIdentityAssurance: row.accountIdentityAssurance,
        hasProviderRow: true,
      };
    }
    if (normProvider === "chatgpt") {
      return {
        authState: profile.authState,
        authRevision: profile.authRevision,
        accountIdentitySha256: profile.accountIdentitySha256,
        accountIdentityAssurance: profile.accountIdentityAssurance,
        hasProviderRow: false,
      };
    }
    return {
      authState: "unknown",
      authRevision: 0,
      accountIdentitySha256: null,
      accountIdentityAssurance: "unverified",
      hasProviderRow: false,
    };
  }

  function resolveBrowserProfile(
    requestedProfileId?: string,
    options?: { actingPrincipalId?: string; requireAuthenticated?: boolean; provider?: WebUiProjectProvider },
  ): BrowserProfileResolutionResult {
    const acting = options?.actingPrincipalId?.trim();
    const provider: WebUiProjectProvider = (options?.provider?.trim().toLowerCase() || "chatgpt") as WebUiProjectProvider;
    const targetId = requestedProfileId?.trim() || defaultBrowserProfileId?.trim();
    let profile: typeof reviewBrowserProfiles.$inferSelect | undefined;

    if (targetId) {
      profile = database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, targetId)).get();
      if (!profile) {
        return {
          ok: false,
          code: "webui_profile_missing",
          provider,
          message: `Configured WebUI browser profile "${targetId}" does not exist.`,
        };
      }
    } else {
      const allProfiles = database.db.select().from(reviewBrowserProfiles).all();
      const eligible = acting ? allProfiles.filter((p) => p.ownerPrincipalId === acting) : allProfiles;
      if (eligible.length === 0) {
        return {
          ok: false,
          code: "webui_profile_missing",
          provider,
          message: allProfiles.length === 0
            ? "No reviewer browser profile is configured; create a profile or set KONTROL_WEBUI_BROWSER_PROFILE_ID."
            : `No reviewer browser profile owned by principal "${acting}" is configured.`,
        };
      }
      if (eligible.length > 1) {
        return {
          ok: false,
          code: "webui_profile_ambiguous",
          provider,
          message: `Multiple reviewer browser profiles exist (${eligible.map((p) => p.id).join(", ")}); set KONTROL_WEBUI_BROWSER_PROFILE_ID explicitly.`,
        };
      }
      profile = eligible[0];
    }

    // P1.2: Enforce browser-profile ownership for operator administration.
    if (acting && profile.ownerPrincipalId !== acting) {
      return {
        ok: false,
        code: "webui_profile_forbidden",
        profileId: profile.id,
        provider,
        message: `Browser profile "${profile.id}" is owned by "${profile.ownerPrincipalId}", not "${acting}".`,
      };
    }

    const authAuthority = readProviderAuthAuthority(profile, provider);

    // P1.15: Distinguish physical profile/CDP transport state from
    // provider-scoped authentication readiness. A transient transport failure
    // (e.g. CDP attach timeout leaving status="blocked" or "stopped") must NOT
    // be misreported as an authentication block when authState is authenticated.
    if (options?.requireAuthenticated) {
      if (authAuthority.authState === "auth_blocked") {
        return {
          ok: false,
          code: "webui_auth_blocked",
          profileId: profile.id,
          provider,
          message: `Browser profile "${profile.id}" authentication for provider "${provider}" is blocked (${authAuthority.authState}/${profile.status}); manual recovery required.`,
        };
      }
      if (authAuthority.authState !== "authenticated") {
        return {
          ok: false,
          code: "webui_auth_required",
          profileId: profile.id,
          provider,
          message: `Browser profile "${profile.id}" is not authenticated for provider "${provider}" (authState=${authAuthority.authState}); complete manual sign-in first.`,
        };
      }
    }

    return {
      ok: true,
      code: "webui_profile_ready",
      profileId: profile.id,
      provider,
      ownerPrincipalId: profile.ownerPrincipalId,
      authRevision: authAuthority.authRevision,
      authState: authAuthority.authState,
      status: profile.status,
    };
  }

  function assertProfileOwnership(profileId: string, actingPrincipalId?: string): { ok: true } | { ok: false; code: string; message: string } {
    const acting = actingPrincipalId?.trim();
    if (!acting) return { ok: true };
    const profile = database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, profileId)).get();
    if (!profile) {
      return { ok: false, code: "webui_profile_missing", message: `Browser profile "${profileId}" does not exist.` };
    }
    if (profile.ownerPrincipalId !== acting) {
      return {
        ok: false,
        code: "webui_profile_forbidden",
        message: `Browser profile "${profileId}" is owned by "${profile.ownerPrincipalId}", not "${acting}".`,
      };
    }
    return { ok: true };
  }

  function recordProfileAccountIdentity(
    profileId: string,
    provider: WebUiProjectProvider,
    expectedAuthRevision: number,
    observed: ObservedWebUiProject,
  ): void {
    if (observed.accountIdentityAssurance !== "verified" || !observed.accountIdentitySha256?.trim()) return;
    const normProvider = (provider || "chatgpt").trim().toLowerCase();
    const sha = observed.accountIdentitySha256.trim();
    const now = new Date().toISOString();
    const existingProviderRow = database.db.select().from(reviewBrowserProviderAuth)
      .where(and(
        eq(reviewBrowserProviderAuth.profileId, profileId),
        eq(reviewBrowserProviderAuth.provider, normProvider),
      ))
      .get();
    if (existingProviderRow) {
      database.db.update(reviewBrowserProviderAuth).set({
        accountIdentitySha256: sha,
        accountIdentityAssurance: "verified",
        updatedAt: now,
      }).where(and(
        eq(reviewBrowserProviderAuth.profileId, profileId),
        eq(reviewBrowserProviderAuth.provider, normProvider),
        eq(reviewBrowserProviderAuth.authRevision, expectedAuthRevision),
      )).run();
    } else if (expectedAuthRevision >= 1) {
      database.db.insert(reviewBrowserProviderAuth).values({
        profileId,
        provider: normProvider,
        authState: "authenticated",
        authRevision: expectedAuthRevision,
        accountIdentitySha256: sha,
        accountIdentityAssurance: "verified",
        lastVerifiedAt: now,
        createdAt: now,
        updatedAt: now,
      }).run();
    }
    if (normProvider === "chatgpt") {
      database.db.update(reviewBrowserProfiles).set({
        accountIdentitySha256: sha,
        accountIdentityAssurance: "verified",
        updatedAt: now,
      }).where(and(
        eq(reviewBrowserProfiles.id, profileId),
        eq(reviewBrowserProfiles.authRevision, expectedAuthRevision),
      )).run();
    }
  }

  /**
   * P0.4: Install managed context block with the REAL binding ID, then read it
   * back and verify the exact managed-block SHA-256 before promoting to active.
   */
  async function installAndVerifyManagedContext(input: {
    profileId: string;
    binding: WebUiProjectBinding;
    displayName: string;
    workspaceProjectId: string;
  }): Promise<
    | { ok: true; contextPolicyVersion: number; contextPolicySha256: string }
    | { ok: false; code: string; message: string }
  > {
    if (!browserAdapter?.readProjectInstructions || !browserAdapter?.writeProjectInstructions) {
      return {
        ok: false,
        code: "browser_adapter_instructions_unavailable",
        message: "Browser project adapter does not support reading and writing Project instructions.",
      };
    }
    const desired = renderManagedProjectContextText({
      bindingId: input.binding.id,
      safeDisplayName: input.displayName,
      workspaceProjectId: input.workspaceProjectId,
    });
    const currentText = await browserAdapter.readProjectInstructions({
      profileId: input.profileId,
      provider: input.binding.provider,
      binding: input.binding,
    });
    if (typeof currentText !== "string") {
      return {
        ok: false,
        code: "project_instructions_unreadable",
        message: "Could not read existing WebUI Project instructions before installing Kontrol managed context.",
      };
    }
    const merged = mergeManagedProjectContext(currentText, desired.block);
    if (!merged.ok) {
      return { ok: false, code: merged.code, message: merged.message };
    }
    await browserAdapter.writeProjectInstructions({
      profileId: input.profileId,
      provider: input.binding.provider,
      binding: input.binding,
      instructions: merged.instructions,
    });
    // Read back and positively verify the exact managed block hash.
    const readBack = await browserAdapter.readProjectInstructions({
      profileId: input.profileId,
      provider: input.binding.provider,
      binding: input.binding,
    });
    if (typeof readBack !== "string") {
      return {
        ok: false,
        code: "project_context_readback_failed",
        message: "Could not read back WebUI Project instructions after writing Kontrol managed context.",
      };
    }
    const extracted = extractManagedProjectContextBlock(readBack);
    if (!extracted.found || extracted.ambiguous || extracted.sha256 !== desired.sha256) {
      return {
        ok: false,
        code: "project_context_verification_failed",
        message: "Read-back WebUI Project instructions did not match the expected Kontrol managed context hash.",
      };
    }
    return {
      ok: true,
      contextPolicyVersion: desired.version,
      contextPolicySha256: desired.sha256,
    };
  }

  function verifyLocalAndAuthCurrency(binding: WebUiProjectBinding): ReturnType<WebUiProjectService["verifyLocalAndAuthCurrency"]> {
    if (binding.status !== "active") {
      return { ok: false, code: "project_not_active", binding, message: `WebUI project binding ${binding.id} is ${binding.status}.` };
    }
    const localProject = database.db.select().from(workspaceProjects).where(eq(workspaceProjects.id, binding.workspaceProjectId)).get();
    if (localProject && binding.localProjectIncarnationSha256) {
      const currentIncarnation = computeLocalProjectIncarnation(localProject.canonicalRoot);
      if (currentIncarnation !== binding.localProjectIncarnationSha256) {
        const updated = store.markStale(
          binding.id,
          "Local project incarnation fingerprint changed; refusing to reuse prior WebUI Project binding for a recreated directory.",
          "stale_local_project",
        ) ?? binding;
        return { ok: false, code: "stale_local_project", binding: updated, message: updated.lastError ?? "Local project incarnation mismatch." };
      }
    }
    const profile = database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, binding.browserProfileId)).get();
    if (profile) {
      const authAuthority = readProviderAuthAuthority(profile, binding.provider);
      if (binding.verifiedAuthRevision !== undefined && binding.verifiedAuthRevision !== authAuthority.authRevision) {
        const updated = store.markStale(
          binding.id,
          `Provider "${binding.provider}" authentication revision changed (${binding.verifiedAuthRevision} -> ${authAuthority.authRevision}); re-verification required.`,
        ) ?? binding;
        return { ok: false, code: "requires_reverification", binding: updated, message: updated.lastError ?? "Auth revision changed." };
      }
    }
    return { ok: true, binding };
  }

  return {
    get hasBrowserAdapter() {
      return Boolean(browserAdapter);
    },

    listActiveBindings() {
      return store.listActive();
    },

    listReadinessRelevantBindings(filter) {
      return store.listReadinessRelevant(filter);
    },

    resolveBrowserProfile,
    verifyLocalAndAuthCurrency,

    async ensureBinding(input) {
      const requireIsolation = input.requireProjectOnlyIsolation !== false;
      const requestedProvider: WebUiProjectProvider = (input.provider?.trim().toLowerCase() || "chatgpt") as WebUiProjectProvider;
      const policySupport = assertProjectPolicySupported(requestedProvider);
      if (!policySupport.ok) return policySupport;
      const resolvedProfile = resolveBrowserProfile(input.browserProfileId, {
        actingPrincipalId: input.actingPrincipalId,
        requireAuthenticated: true,
        provider: requestedProvider,
      });
      if (!resolvedProfile.ok) {
        return { ok: false, code: resolvedProfile.code, message: resolvedProfile.message };
      }
      const localProject = database.db.select().from(workspaceProjects).where(eq(workspaceProjects.id, input.workspaceProjectId)).get();
      if (!localProject) {
        return { ok: false, code: "unknown_workspace_project", message: `Unknown local workspace project: ${input.workspaceProjectId}` };
      }
      const existing = store.getForWorkspaceProject({
        workspaceProjectId: input.workspaceProjectId,
        browserProfileId: resolvedProfile.profileId,
        provider: requestedProvider,
      });
      if (existing) {
        if (existing.status === "uncertain") {
          return {
            ok: false,
            code: "webui_project_uncertain",
            binding: existing,
            message: `WebUI project binding ${existing.id} is uncertain after a previous creation attempt; reconcile or attach manually instead of creating a duplicate.`,
          };
        }
        if (existing.status === "provisioning") {
          return {
            ok: false,
            code: "webui_project_provisioning",
            binding: existing,
            message: `WebUI project binding ${existing.id} is currently provisioning; concurrent creation is fenced.`,
          };
        }
        if (existing.status === "verification_pending") {
          return {
            ok: false,
            code: "webui_project_verification_pending",
            binding: existing,
            message: `WebUI project binding ${existing.id} is pending verification (managed instructions or policy were not yet verified); run reconcile_webui_project_binding or sync_webui_project_context before activating.`,
          };
        }
        const checked = verifyLocalAndAuthCurrency(existing);
        if (checked.ok) {
          const iso = checkIsolationPolicy(checked.binding.memoryMode, requireIsolation);
          if (!iso.ok) return { ok: false, code: iso.code, binding: checked.binding, message: iso.message };
          // Item #3: Fail closed for BOTH shared and unknown sharing status on automatic supervision!
          const share = checkSharingPolicy(checked.binding.sharingStatus, false);
          if (!share.ok) {
            return { ok: false, code: share.code, binding: checked.binding, message: share.message };
          }
          // Live-reverify existing active binding before returning it for guarded missions.
          if (browserAdapter?.verifyProjectPolicy || browserAdapter?.verifyProject) {
            const livePolicy: ObservedWebUiProjectPolicy = browserAdapter.verifyProjectPolicy
              ? await browserAdapter.verifyProjectPolicy({ profileId: resolvedProfile.profileId, provider: requestedProvider, binding: checked.binding })
              : await browserAdapter.verifyProject!({ profileId: resolvedProfile.profileId, provider: requestedProvider, binding: checked.binding });
            if (livePolicy.status !== "verified_project" || livePolicy.projectKey !== checked.binding.webuiProjectKey) {
              const stale = store.markStale(checked.binding.id, `Live WebUI Project verification failed (${livePolicy.status}); re-verification required.`) ?? checked.binding;
              return { ok: false, code: "project_verification_failed", binding: stale, message: stale.lastError ?? "Live WebUI Project verification failed." };
            }
            const liveShare = checkSharingPolicy(livePolicy.sharingStatus ?? "unknown", false);
            if (!liveShare.ok) {
              const stale = store.markStale(checked.binding.id, liveShare.message) ?? checked.binding;
              return { ok: false, code: liveShare.code, binding: stale, message: liveShare.message };
            }
            const liveIso = checkIsolationPolicy(livePolicy.memoryMode ?? "unknown", requireIsolation);
            if (!liveIso.ok) {
              const stale = store.markStale(checked.binding.id, liveIso.message) ?? checked.binding;
              return { ok: false, code: liveIso.code, binding: stale, message: liveIso.message };
            }
            if (
              checked.binding.verifiedAccountIdentitySha256
              && livePolicy.accountIdentitySha256
              && checked.binding.verifiedAccountIdentitySha256 !== livePolicy.accountIdentitySha256
            ) {
              const stale = store.markStale(checked.binding.id, "Live browser account identity does not match bound WebUI Project account.") ?? checked.binding;
              return { ok: false, code: "webui_project_account_mismatch", binding: stale, message: stale.lastError ?? "Account identity mismatch." };
            }
            if (browserAdapter.verifyProjectPolicy) {
              if (!livePolicy.instructionsReadable) {
                const stale = store.markStale(checked.binding.id, "Live WebUI Project instructions could not be read for verification.") ?? checked.binding;
                return { ok: false, code: "webui_project_context_unverifiable", binding: stale, message: stale.lastError ?? "Project instructions unreadable." };
              }
              if (livePolicy.managedContextSha256 !== checked.binding.contextPolicySha256) {
                const stale = store.markStale(checked.binding.id, "Live WebUI Project managed instructions drifted from bound contextPolicySha256; run sync_webui_project_context.") ?? checked.binding;
                return { ok: false, code: "webui_project_context_stale", binding: stale, message: stale.lastError ?? "Managed instructions drifted." };
              }
            } else if (browserAdapter.readProjectInstructions) {
              const liveText = await browserAdapter.readProjectInstructions({ profileId: resolvedProfile.profileId, provider: requestedProvider, binding: checked.binding });
              if (typeof liveText !== "string") {
                const stale = store.markStale(checked.binding.id, "Live WebUI Project instructions could not be read for verification.") ?? checked.binding;
                return { ok: false, code: "webui_project_context_unverifiable", binding: stale, message: stale.lastError ?? "Project instructions unreadable." };
              }
              const extracted = extractManagedProjectContextBlock(liveText);
              if (!extracted.found || extracted.ambiguous || extracted.sha256 !== checked.binding.contextPolicySha256) {
                const stale = store.markStale(checked.binding.id, "Live WebUI Project managed instructions drifted from bound contextPolicySha256; run sync_webui_project_context.") ?? checked.binding;
                return { ok: false, code: "webui_project_context_stale", binding: stale, message: stale.lastError ?? "Managed instructions drifted." };
              }
            }
          }
          return { ok: true, binding: checked.binding };
        }
        if (checked.code === "stale_local_project") {
          return { ok: false, code: "stale_local_project", binding: checked.binding, message: checked.message };
        }
        if (checked.code === "requires_reverification") {
          return { ok: false, code: "project_binding_stale", binding: checked.binding, message: checked.message };
        }
      }

      if (input.allowCreate === false || !browserAdapter?.createProject) {
        return {
          ok: false,
          code: browserAdapter?.createProject ? "webui_project_binding_required" : "browser_adapter_unavailable",
          binding: existing,
          message: browserAdapter?.createProject
            ? "No verified WebUI Project binding exists for this local project and browser profile; attach or create a WebUI Project first."
            : "WebUI Project browser adapter is unavailable; cannot automatically provision a WebUI Project.",
        };
      }

      const incarnation = computeLocalProjectIncarnation(localProject.canonicalRoot);
      const displayName = safeProjectDisplayName(localProject.canonicalRoot, localProject.id);
      const preliminaryContext = renderManagedProjectContextText({
        bindingId: existing?.id ?? "pending",
        safeDisplayName: displayName,
        workspaceProjectId: localProject.id,
      });

      // Remote Project discovery before automatic creation: if the local DB
      // binding was lost but a managed ChatGPT Project for this workspaceProjectId
      // already exists, recover and attach it instead of creating a duplicate.
      let discoveredMatch: DiscoveredWebUiProjectCandidate | undefined;
      if (browserAdapter.discoverProjectCandidates) {
        const discovery = await browserAdapter.discoverProjectCandidates({
          profileId: resolvedProfile.profileId,
          provider: requestedProvider,
          suggestedTitle: displayName,
          workspaceProjectId: localProject.id,
        });
        if (discovery.status !== "complete") {
          return {
            ok: false,
            code: "webui_project_discovery_incomplete",
            binding: existing,
            message: `Remote WebUI Project discovery was ${discovery.status}${discovery.reason ? ` (${discovery.reason})` : ""}; refusing to silently create a duplicate Project. Attach or create explicitly.`,
          };
        }
        const verifiedMatches = discovery.candidates.filter((candidate) => {
          if (candidate.status !== "verified_project" || !candidate.projectKey || !candidate.canonicalUrl) return false;
          if (typeof candidate.instructionsText !== "string") return false;
          const extracted = extractManagedProjectContextBlock(candidate.instructionsText);
          return extracted.found && !extracted.ambiguous && Boolean(extracted.block?.includes(`(${localProject.id})`));
        });
        if (verifiedMatches.length > 1) {
          return {
            ok: false,
            code: "webui_project_discovery_ambiguous",
            binding: existing,
            message: `Found ${verifiedMatches.length} remote WebUI Projects matching local project ${localProject.id}; attach the exact Project explicitly.`,
          };
        }
        discoveredMatch = verifiedMatches[0];
      }

      // P0.3: Acquire exclusive CAS provisioning lease before crossing remote create/attach boundary.
      const lease = store.beginProvisioning({
        workspaceProjectId: localProject.id,
        browserProfileId: resolvedProfile.profileId,
        provider: requestedProvider,
        suggestedTitle: displayName,
        localProjectIncarnationSha256: incarnation,
        contextPolicyVersion: preliminaryContext.version,
        contextPolicySha256: preliminaryContext.sha256,
      });
      if (!lease.acquired) {
        return {
          ok: false,
          code: lease.binding.status === "uncertain" ? "webui_project_uncertain" : "webui_project_provisioning",
          binding: lease.binding,
          message: lease.reason,
        };
      }

      const { binding: provisioning, provisioningNonce } = lease;
      const finalContext = renderManagedProjectContextText({
        bindingId: provisioning.id,
        safeDisplayName: displayName,
        workspaceProjectId: localProject.id,
      });

      let effect: "not_sent" | "maybe_sent" | "created" = "not_sent";
      try {
        const created: ObservedWebUiProject = discoveredMatch
          ? { ...discoveredMatch, effect: "created" }
          : await browserAdapter.createProject({
              profileId: resolvedProfile.profileId,
              provider: requestedProvider,
              suggestedTitle: displayName,
              memoryMode: "project_only",
              managedInstructions: finalContext.block,
            });
        // Item #8: Determine creation boundary certainty from explicit adapter effect.
        effect = created.effect ?? (created.crossedCreateBoundary ? "maybe_sent" : (created.status === "verified_project" ? "created" : "not_sent"));
        if (created.status !== "verified_project" || !created.projectKey || !created.canonicalUrl) {
          if (effect === "not_sent") {
            const failed = store.markFailed(
              provisioning.id,
              `Project creation aborted before remote create (${created.status}); safe to retry.`,
              { expectedRevision: provisioning.revision, expectedProvisioningNonce: provisioningNonce },
            );
            return {
              ok: false,
              code: "webui_project_provisioning_failed",
              binding: failed,
              message: `Automatic WebUI Project creation aborted before creating a remote Project (${created.status}); safe to retry.`,
            };
          }
          const uncertain = store.markUncertain(
            provisioning.id,
            `Project creation returned ${created.status} after crossing create boundary; reconcile manually before retrying.`,
            { expectedRevision: provisioning.revision, expectedProvisioningNonce: provisioningNonce },
          );
          return {
            ok: false,
            code: "webui_project_uncertain",
            binding: uncertain,
            message: `Automatic WebUI Project creation could not positively verify project identity (${created.status}); reconcile before retrying.`,
          };
        }

        // P0.5 / P0.6: Never fabricate memoryMode or sharingStatus.
        const observedMemory: WebUiProjectMemoryMode = created.memoryMode ?? "unknown";
        const observedSharing: WebUiProjectSharingStatus = created.sharingStatus ?? "unknown";
        recordProfileAccountIdentity(resolvedProfile.profileId, requestedProvider, resolvedProfile.authRevision, created);

        // P0.4: Reserve verification_pending with the real binding ID before read-back verification.
        const pending = store.reserveVerificationPending({
          expectedId: provisioning.id,
          expectedRevision: provisioning.revision,
          expectedProvisioningNonce: provisioningNonce,
          workspaceProjectId: localProject.id,
          browserProfileId: resolvedProfile.profileId,
          provider: requestedProvider,
          webuiProjectKey: created.projectKey,
          webuiProjectUrl: created.canonicalUrl,
          webuiProjectTitle: created.title ?? displayName,
          localProjectIncarnationSha256: incarnation,
          contextPolicyVersion: finalContext.version,
          contextPolicySha256: finalContext.sha256,
          memoryMode: observedMemory,
          sharingStatus: observedSharing,
          verifiedAuthRevision: resolvedProfile.authRevision,
          verifiedAccountIdentitySha256: created.accountIdentitySha256,
          accountIdentityAssurance: created.accountIdentityAssurance ?? (created.accountIdentitySha256 ? "verified" : "unverified"),
        });

        const shareCheck = checkSharingPolicy(observedSharing, false);
        if (!shareCheck.ok) {
          return { ok: false, code: shareCheck.code, binding: pending, message: shareCheck.message };
        }
        const isoCheck = checkIsolationPolicy(observedMemory, requireIsolation);
        if (!isoCheck.ok) {
          return { ok: false, code: isoCheck.code, binding: pending, message: isoCheck.message };
        }

        // P0.4 / P1: Read-back & writeProjectInstructions are MANDATORY for automatic Project activation.
        if (!browserAdapter.readProjectInstructions || !browserAdapter.writeProjectInstructions) {
          return {
            ok: false,
            code: "browser_adapter_instructions_unavailable",
            binding: pending,
            message: "Browser project adapter must support reading and writing Project instructions before activating a WebUI Project.",
          };
        }
        let verifiedVersion = finalContext.version;
        let verifiedSha = finalContext.sha256;
        const currentReadBack = await browserAdapter.readProjectInstructions({
          profileId: resolvedProfile.profileId,
          provider: requestedProvider,
          binding: pending,
        });
        const extracted = typeof currentReadBack === "string"
          ? extractManagedProjectContextBlock(currentReadBack)
          : { found: false, ambiguous: false };
        if (!extracted.found || extracted.ambiguous || extracted.sha256 !== finalContext.sha256) {
          const installed = await installAndVerifyManagedContext({
            profileId: resolvedProfile.profileId,
            binding: pending,
            displayName,
            workspaceProjectId: localProject.id,
          });
          if (!installed.ok) {
            return { ok: false, code: installed.code, binding: pending, message: installed.message };
          }
          verifiedVersion = installed.contextPolicyVersion;
          verifiedSha = installed.contextPolicySha256;
        }

        const active = store.activateBinding({
          id: pending.id,
          expectedRevision: pending.revision,
          expectedProvisioningNonce: provisioningNonce,
          webuiProjectKey: created.projectKey,
          webuiProjectUrl: created.canonicalUrl,
          webuiProjectTitle: created.title ?? displayName,
          localProjectIncarnationSha256: incarnation,
          contextPolicyVersion: verifiedVersion,
          contextPolicySha256: verifiedSha,
          memoryMode: observedMemory,
          sharingStatus: observedSharing,
          verifiedAuthRevision: resolvedProfile.authRevision,
          verifiedAccountIdentitySha256: created.accountIdentitySha256,
          accountIdentityAssurance: created.accountIdentityAssurance ?? (created.accountIdentitySha256 ? "verified" : "unverified"),
        });
        return { ok: true, binding: active };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const maybeSent = error instanceof WebUiProjectCreationError
          ? error.effect === "maybe_sent"
          : effect !== "not_sent";
        const updated = maybeSent
          ? store.markUncertain(provisioning.id, `Project provisioning interrupted after create boundary: ${msg}`, {
            expectedRevision: provisioning.revision,
            expectedProvisioningNonce: provisioningNonce,
          })
          : store.markFailed(provisioning.id, `Project provisioning failed before create boundary: ${msg}`, {
            expectedRevision: provisioning.revision,
            expectedProvisioningNonce: provisioningNonce,
          });
        return {
          ok: false,
          code: maybeSent ? "webui_project_uncertain" : "webui_project_provisioning_failed",
          binding: updated,
          message: `WebUI Project creation failed (${msg}); binding marked ${maybeSent ? "uncertain" : "failed"}.`,
        };
      }
    },

    async attachExistingProject(input) {
      const requireIsolation = input.requireProjectOnlyIsolation ?? false;
      const requestedProvider: WebUiProjectProvider = (input.provider?.trim().toLowerCase() || "chatgpt") as WebUiProjectProvider;
      const policySupport = assertProjectPolicySupported(requestedProvider);
      if (!policySupport.ok) return policySupport;
      const resolvedProfile = resolveBrowserProfile(input.browserProfileId, {
        actingPrincipalId: input.actingPrincipalId,
        requireAuthenticated: true,
        provider: requestedProvider,
      });
      if (!resolvedProfile.ok) {
        return { ok: false, code: resolvedProfile.code, message: resolvedProfile.message };
      }
      const localProject = database.db.select().from(workspaceProjects).where(eq(workspaceProjects.id, input.workspaceProjectId)).get();
      if (!localProject) {
        return { ok: false, code: "unknown_workspace_project", message: `Unknown local workspace project: ${input.workspaceProjectId}` };
      }
      if (!browserAdapter) {
        return { ok: false, code: "browser_adapter_unavailable", message: "Browser project adapter is unavailable." };
      }
      const observed = await browserAdapter.inspectTargetProject({
        profileId: resolvedProfile.profileId,
        provider: requestedProvider,
        targetId: input.targetId,
      });
      if (observed.status !== "verified_project" || !observed.projectKey || !observed.canonicalUrl) {
        return {
          ok: false,
          code: observed.status === "authentication_required" ? "authentication_required" : "project_verification_failed",
          message: `Selected tab is not a positively verified WebUI Project (${observed.status}).`,
        };
      }

      // P0.5 / P0.6: Fail closed on unknown sharing status and unacknowledged shared projects.
      const observedMemory: WebUiProjectMemoryMode = observed.memoryMode ?? "unknown";
      const observedSharing: WebUiProjectSharingStatus = observed.sharingStatus ?? "unknown";
      const shareCheck = checkSharingPolicy(observedSharing, input.allowSharedProject);
      if (!shareCheck.ok) {
        return { ok: false, code: shareCheck.code, message: shareCheck.message };
      }
      const isoCheck = checkIsolationPolicy(observedMemory, requireIsolation);
      if (!isoCheck.ok) {
        return { ok: false, code: isoCheck.code, message: isoCheck.message };
      }

      const incarnation = computeLocalProjectIncarnation(localProject.canonicalRoot);
      const displayName = safeProjectDisplayName(localProject.canonicalRoot, localProject.id);
      recordProfileAccountIdentity(resolvedProfile.profileId, requestedProvider, resolvedProfile.authRevision, observed);

      // P0.4 / P0.25: Reserve durable verification_pending row FIRST (superseding any
      // existing binding with a different remote key), so the REAL binding ID is
      // embedded in the managed context block before activation.
      const pending = store.reserveVerificationPending({
        workspaceProjectId: localProject.id,
        browserProfileId: resolvedProfile.profileId,
        provider: requestedProvider,
        webuiProjectKey: observed.projectKey,
        webuiProjectUrl: observed.canonicalUrl,
        webuiProjectTitle: observed.title,
        localProjectIncarnationSha256: incarnation,
        contextPolicyVersion: 1,
        contextPolicySha256: "pending",
        memoryMode: observedMemory,
        sharingStatus: observedSharing,
        verifiedAuthRevision: resolvedProfile.authRevision,
        verifiedAccountIdentitySha256: observed.accountIdentitySha256,
        accountIdentityAssurance: observed.accountIdentityAssurance ?? (observed.accountIdentitySha256 ? "verified" : "unverified"),
      });

      if (!browserAdapter.readProjectInstructions || !browserAdapter.writeProjectInstructions) {
        return {
          ok: false,
          code: "browser_adapter_instructions_unavailable",
          binding: pending,
          message: "Browser project adapter must support reading and writing Project instructions before activating an attached WebUI Project.",
        };
      }
      const installed = await installAndVerifyManagedContext({
        profileId: resolvedProfile.profileId,
        binding: pending,
        displayName,
        workspaceProjectId: localProject.id,
      });
      if (!installed.ok) {
        // Leave binding in verification_pending (never active!) on failure.
        return { ok: false, code: installed.code, binding: pending, message: installed.message };
      }
      const contextVersion = installed.contextPolicyVersion;
      const contextSha = installed.contextPolicySha256;

      const active = store.activateBinding({
        id: pending.id,
        expectedRevision: pending.revision,
        webuiProjectKey: observed.projectKey,
        webuiProjectUrl: observed.canonicalUrl,
        webuiProjectTitle: observed.title,
        localProjectIncarnationSha256: incarnation,
        contextPolicyVersion: contextVersion,
        contextPolicySha256: contextSha,
        memoryMode: observedMemory,
        sharingStatus: observedSharing,
        verifiedAuthRevision: resolvedProfile.authRevision,
        verifiedAccountIdentitySha256: observed.accountIdentitySha256,
        accountIdentityAssurance: observed.accountIdentityAssurance ?? (observed.accountIdentitySha256 ? "verified" : "unverified"),
      });
      return { ok: true, binding: active };
    },

    async syncProjectContext(input) {
      const existing = store.getById(input.bindingId);
      if (!existing) {
        return { ok: false, code: "not_found", message: `Unknown WebUI project binding: ${input.bindingId}` };
      }
      const policySupport = assertProjectPolicySupported(existing.provider);
      if (!policySupport.ok) return { ...policySupport, binding: existing };
      const own = assertProfileOwnership(existing.browserProfileId, input.actingPrincipalId);
      if (!own.ok) return own;
      // P1: Refuse remote instruction mutation while active routes, active/uncertain browser turns,
      // or pending/dispatched supervisor decisions reference this binding.
      const refReason = store.getActiveReferenceReason(existing.id);
      if (refReason) {
        return {
          ok: false,
          code: "webui_project_in_use",
          binding: existing,
          message: `Cannot modify WebUI Project instructions while binding is in use: ${refReason}`,
        };
      }
      if (!browserAdapter?.readProjectInstructions || !browserAdapter?.writeProjectInstructions) {
        return { ok: false, code: "browser_adapter_unavailable", message: "Browser project instruction adapter is unavailable." };
      }
      const localProject = database.db.select().from(workspaceProjects).where(eq(workspaceProjects.id, existing.workspaceProjectId)).get();
      if (!localProject) {
        return { ok: false, code: "unknown_workspace_project", message: `Unknown local workspace project: ${existing.workspaceProjectId}` };
      }
      const displayName = safeProjectDisplayName(localProject.canonicalRoot, localProject.id);
      const installed = await installAndVerifyManagedContext({
        profileId: existing.browserProfileId,
        binding: existing,
        displayName,
        workspaceProjectId: localProject.id,
      });
      if (!installed.ok) {
        return { ok: false, code: installed.code, binding: existing, message: installed.message };
      }
      const updated = store.updateContextPolicy(existing.id, {
        contextPolicyVersion: installed.contextPolicyVersion,
        contextPolicySha256: installed.contextPolicySha256,
        expectedRevision: existing.revision,
      });
      return { ok: true, binding: updated ?? existing };
    },

    async reconcileUncertainBinding(input) {
      const existing = store.getById(input.bindingId);
      if (!existing) {
        return { ok: false, code: "not_found", message: `Unknown WebUI project binding: ${input.bindingId}` };
      }
      const policySupport = assertProjectPolicySupported(existing.provider);
      if (!policySupport.ok) return { ...policySupport, binding: existing };
      const own = assertProfileOwnership(existing.browserProfileId, input.actingPrincipalId);
      if (!own.ok) return own;
      const isExpiredProvisioning = existing.status === "provisioning"
        && (!existing.provisioningLeaseExpiresAt || Date.parse(existing.provisioningLeaseExpiresAt) <= Date.now());
      if (existing.status !== "uncertain" && existing.status !== "verification_pending" && !isExpiredProvisioning) {
        return {
          ok: false,
          code: "invalid_reconcile_state",
          binding: existing,
          message: `Binding ${existing.id} is in state "${existing.status}" and does not require reconciliation.`,
        };
      }
      if (!browserAdapter) {
        return { ok: false, code: "browser_adapter_unavailable", message: "Browser project adapter is unavailable." };
      }
      const resolvedProfile = resolveBrowserProfile(existing.browserProfileId, {
        actingPrincipalId: input.actingPrincipalId,
        requireAuthenticated: true,
        provider: existing.provider,
      });
      if (!resolvedProfile.ok) {
        return { ok: false, code: resolvedProfile.code, binding: existing, message: resolvedProfile.message };
      }
      const observed = await browserAdapter.inspectTargetProject({
        profileId: existing.browserProfileId,
        provider: existing.provider,
        targetId: input.targetId,
      });
      if (observed.status !== "verified_project" || !observed.projectKey || !observed.canonicalUrl) {
        return {
          ok: false,
          code: "project_verification_failed",
          binding: existing,
          message: `Could not positively verify candidate WebUI Project (${observed.status}); binding remains ${existing.status}.`,
        };
      }
      const observedMemory: WebUiProjectMemoryMode = observed.memoryMode ?? "unknown";
      const observedSharing: WebUiProjectSharingStatus = observed.sharingStatus ?? "unknown";
      const shareCheck = checkSharingPolicy(observedSharing, input.allowSharedProject);
      if (!shareCheck.ok) return { ok: false, code: shareCheck.code, binding: existing, message: shareCheck.message };
      const isoCheck = checkIsolationPolicy(observedMemory, input.requireProjectOnlyIsolation ?? true);
      if (!isoCheck.ok) return { ok: false, code: isoCheck.code, binding: existing, message: isoCheck.message };

      const localProject = database.db.select().from(workspaceProjects).where(eq(workspaceProjects.id, existing.workspaceProjectId)).get();
      if (!localProject) {
        return { ok: false, code: "unknown_workspace_project", message: `Unknown local workspace project: ${existing.workspaceProjectId}` };
      }
      const incarnation = computeLocalProjectIncarnation(localProject.canonicalRoot);
      const displayName = safeProjectDisplayName(localProject.canonicalRoot, localProject.id);
      recordProfileAccountIdentity(existing.browserProfileId, existing.provider, resolvedProfile.authRevision, observed);

      const pending = store.reserveVerificationPending({
        expectedId: existing.id,
        expectedRevision: existing.revision,
        workspaceProjectId: localProject.id,
        browserProfileId: existing.browserProfileId,
        provider: existing.provider,
        webuiProjectKey: observed.projectKey,
        webuiProjectUrl: observed.canonicalUrl,
        webuiProjectTitle: observed.title,
        localProjectIncarnationSha256: incarnation,
        contextPolicyVersion: existing.contextPolicyVersion,
        contextPolicySha256: existing.contextPolicySha256,
        memoryMode: observedMemory,
        sharingStatus: observedSharing,
        verifiedAuthRevision: resolvedProfile.authRevision,
        verifiedAccountIdentitySha256: observed.accountIdentitySha256,
        accountIdentityAssurance: observed.accountIdentityAssurance ?? (observed.accountIdentitySha256 ? "verified" : "unverified"),
      });

      if (!browserAdapter.readProjectInstructions || !browserAdapter.writeProjectInstructions) {
        return {
          ok: false,
          code: "browser_adapter_instructions_unavailable",
          binding: pending,
          message: "Browser project adapter must support reading and writing Project instructions before reconciling and activating a WebUI Project.",
        };
      }
      const installed = await installAndVerifyManagedContext({
        profileId: existing.browserProfileId,
        binding: pending,
        displayName,
        workspaceProjectId: localProject.id,
      });
      if (!installed.ok) {
        return { ok: false, code: installed.code, binding: pending, message: installed.message };
      }
      const contextVersion = installed.contextPolicyVersion;
      const contextSha = installed.contextPolicySha256;

      const active = store.activateBinding({
        id: pending.id,
        expectedRevision: pending.revision,
        webuiProjectKey: observed.projectKey,
        webuiProjectUrl: observed.canonicalUrl,
        webuiProjectTitle: observed.title,
        localProjectIncarnationSha256: incarnation,
        contextPolicyVersion: contextVersion,
        contextPolicySha256: contextSha,
        memoryMode: observedMemory,
        sharingStatus: observedSharing,
        verifiedAuthRevision: resolvedProfile.authRevision,
        verifiedAccountIdentitySha256: observed.accountIdentitySha256,
        accountIdentityAssurance: observed.accountIdentityAssurance ?? (observed.accountIdentitySha256 ? "verified" : "unverified"),
      });
      return { ok: true, binding: active };
    },

    async refreshBinding(bindingId, options) {
      const existing = store.getById(bindingId);
      if (!existing) {
        return { ok: false, code: "not_found", message: `Unknown WebUI project binding: ${bindingId}` };
      }
      const policySupport = assertProjectPolicySupported(existing.provider);
      if (!policySupport.ok) return policySupport;
      const own = assertProfileOwnership(existing.browserProfileId, options?.actingPrincipalId);
      if (!own.ok) return own;
      if (!browserAdapter?.verifyProject) {
        return { ok: false, code: "browser_adapter_unavailable", message: "Browser project verification adapter is unavailable." };
      }
      const profile = database.db.select().from(reviewBrowserProfiles).where(eq(reviewBrowserProfiles.id, existing.browserProfileId)).get();
      const authAuthority = profile ? readProviderAuthAuthority(profile, existing.provider) : undefined;
      const observed = await browserAdapter.verifyProject({ profileId: existing.browserProfileId, provider: existing.provider, binding: existing });
      if (observed.status !== "verified_project" || !observed.projectKey) {
        store.markUnavailable(existing.id, `Verification failed: ${observed.status}`);
        return { ok: false, code: "project_verification_failed", message: `WebUI Project verification failed (${observed.status}).` };
      }
      // P1: Title change alone does not break identity; stable project-key change fences binding!
      if (existing.webuiProjectKey && observed.projectKey !== existing.webuiProjectKey) {
        store.markStale(existing.id, `Observed WebUI project key "${observed.projectKey}" does not match bound key "${existing.webuiProjectKey}".`);
        return { ok: false, code: "project_identity_changed", message: "Observed WebUI Project key changed; binding marked stale." };
      }
      // Enforce private sharing, verified isolation, and matching verified account identity BEFORE touchVerified().
      const observedSharing: WebUiProjectSharingStatus = observed.sharingStatus ?? "unknown";
      const shareCheck = checkSharingPolicy(observedSharing, false);
      if (!shareCheck.ok) {
        store.markStale(existing.id, shareCheck.message);
        return { ok: false, code: shareCheck.code, message: shareCheck.message };
      }
      const observedMemory: WebUiProjectMemoryMode = observed.memoryMode ?? "unknown";
      const isoCheck = checkIsolationPolicy(observedMemory, true);
      if (!isoCheck.ok) {
        store.markStale(existing.id, isoCheck.message);
        return { ok: false, code: isoCheck.code, message: isoCheck.message };
      }
      if (observed.accountIdentityAssurance !== "verified" || !observed.accountIdentitySha256) {
        store.markStale(existing.id, "Live WebUI Project account identity could not be positively verified during refresh.");
        return { ok: false, code: "webui_account_identity_unverified", message: "Live WebUI Project account identity could not be verified." };
      }
      if (authAuthority?.accountIdentitySha256 && authAuthority.accountIdentitySha256 !== observed.accountIdentitySha256) {
        store.markStale(existing.id, "Live WebUI Project account identity does not match current provider account on browser profile.");
        return { ok: false, code: "webui_project_account_mismatch", message: "Live WebUI Project account identity does not match browser profile provider account." };
      }
      if (profile && authAuthority) {
        recordProfileAccountIdentity(existing.browserProfileId, existing.provider, authAuthority.authRevision, observed);
      }
      // Live managed context block verification is mandatory (fail closed when unreadable).
      if (!browserAdapter.readProjectInstructions) {
        store.markStale(existing.id, "Browser project adapter cannot read instructions to verify managed context.");
        return { ok: false, code: "webui_project_context_unverifiable", message: "Browser project adapter cannot read instructions for verification." };
      }
      const liveInstructions = await browserAdapter.readProjectInstructions({ profileId: existing.browserProfileId, provider: existing.provider, binding: existing });
      if (typeof liveInstructions !== "string") {
        store.markStale(existing.id, "Live WebUI Project instructions could not be read during refresh.");
        return { ok: false, code: "webui_project_context_unverifiable", message: "Live WebUI Project instructions could not be read during refresh." };
      }
      const extracted = extractManagedProjectContextBlock(liveInstructions);
      if (!extracted.found || extracted.ambiguous || extracted.sha256 !== existing.contextPolicySha256) {
        store.markStale(existing.id, "Live WebUI Project managed instructions drifted from bound contextPolicySha256; run sync_webui_project_context.");
        return { ok: false, code: "webui_project_context_stale", message: "Live WebUI Project managed context drifted; run sync_webui_project_context." };
      }
      const updated = store.touchVerified(existing.id, {
        webuiProjectUrl: observed.canonicalUrl,
        webuiProjectTitle: observed.title,
        verifiedAuthRevision: authAuthority?.authRevision,
        verifiedAccountIdentitySha256: observed.accountIdentitySha256,
        accountIdentityAssurance: "verified",
        memoryMode: observedMemory,
        sharingStatus: observedSharing,
        expectedRevision: existing.revision,
      });
      return { ok: true, binding: updated ?? existing };
    },

    detachBinding(bindingId, options) {
      const existing = store.getById(bindingId);
      if (!existing) return { detached: false, reason: `Unknown WebUI project binding: ${bindingId}` };
      const own = assertProfileOwnership(existing.browserProfileId, options?.actingPrincipalId);
      if (!own.ok) return { detached: false, reason: own.message, binding: existing };
      return store.detach(bindingId);
    },
  };
}
