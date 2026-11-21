/**
 * Single authoritative WebUI Project binding validator (P0.7, P0.26).
 *
 * Used identically across:
 *   - reviewRoutes.configure()
 *   - mission bootstrap preflight
 *   - ReviewerJobStore.claim()
 *   - authorizeWebUiTurn() / authorizeWebUiInspection()
 */
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  reviewBrowserProfiles,
  webuiProjectBindings,
  workspaceProjects,
  workspaceSessions,
  workSessions,
} from "../db/schema.js";
import type { WebUiProjectBinding } from "./types.js";
import { createWebUiProjectBindingStore } from "./store.js";

/**
 * Shared exact-turn Project-policy receipt hash computed after live
 * `verifyWebUiProjectPolicy()` succeeds at dispatch and verified at settlement.
 */
export function computeProjectPolicyReceipt(input: {
  projectKey: string;
  bindingId: string;
  bindingRevision: number;
  contextPolicyVersion: number;
  contextPolicySha256: string;
  profileId: string;
  browserGeneration: number;
  profileAuthRevision: number;
  accountIdentitySha256?: string;
  conversationPolicy: "fresh" | "pinned";
}): string {
  return createHash("sha256").update(JSON.stringify({
    v: 2,
    projectKey: input.projectKey,
    bindingId: input.bindingId,
    bindingRevision: input.bindingRevision,
    contextPolicyVersion: input.contextPolicyVersion,
    contextPolicySha256: input.contextPolicySha256,
    profileId: input.profileId,
    browserGeneration: input.browserGeneration,
    profileAuthRevision: input.profileAuthRevision,
    accountIdentitySha256: input.accountIdentitySha256 ?? null,
    conversationPolicy: input.conversationPolicy,
  })).digest("hex");
}

export interface ValidateRouteProjectBindingInput {
  database: DatabaseHandle;
  bindingId: string;
  expectedBindingRevision?: number;
  expectedBrowserProfileId?: string;
  expectedWorkspaceProjectId?: string;
  workSessionId?: string;
  /** Require strict project_only + verified context isolation (default true). */
  requireVerifiedIsolation?: boolean;
  /** Require private sharing status unless explicitly waived (default true for automatic supervision). */
  requirePrivateSharing?: boolean;
  /** Require positively verified, matching account identity on both profile and binding (default true). */
  requireVerifiedAccountIdentity?: boolean;
}

export type ValidateRouteProjectBindingResult =
  | { ok: true; binding: WebUiProjectBinding; profileAuthRevision: number }
  | { ok: false; code: string; message: string };

export function resolveWorkSessionProjectId(database: DatabaseHandle, workSessionId: string): string | undefined {
  const ws = database.db.select({ workspaceSessionId: workSessions.workspaceSessionId })
    .from(workSessions)
    .where(eq(workSessions.id, workSessionId))
    .get();
  if (!ws) return undefined;
  const session = database.db.select({ projectId: workspaceSessions.projectId, root: workspaceSessions.root })
    .from(workspaceSessions)
    .where(eq(workspaceSessions.id, ws.workspaceSessionId))
    .get();
  if (session?.projectId) return session.projectId;
  if (session?.root) {
    return database.db.select({ id: workspaceProjects.id })
      .from(workspaceProjects)
      .where(eq(workspaceProjects.canonicalRoot, session.root))
      .get()?.id;
  }
  return undefined;
}

export function validateRouteProjectBinding(
  input: ValidateRouteProjectBindingInput,
): ValidateRouteProjectBindingResult {
  const store = createWebUiProjectBindingStore(input.database);
  const binding = store.getById(input.bindingId);
  if (!binding) {
    return {
      ok: false,
      code: "webui_project_binding_unavailable",
      message: `WebUI Project binding ${input.bindingId} does not exist.`,
    };
  }
  if (binding.status !== "active") {
    return {
      ok: false,
      code: binding.status === "stale" || binding.status === "stale_local_project"
        ? "webui_project_binding_stale"
        : "webui_project_binding_unavailable",
      message: `WebUI Project binding ${binding.id} is not active (status=${binding.status}).`,
    };
  }
  if (
    input.expectedBindingRevision !== undefined
    && binding.revision !== input.expectedBindingRevision
  ) {
    return {
      ok: false,
      code: "webui_project_binding_stale",
      message: `WebUI Project binding ${binding.id} revision mismatch (expected ${input.expectedBindingRevision}, actual ${binding.revision}).`,
    };
  }
  if (!binding.webuiProjectKey?.trim() || !binding.webuiProjectUrl?.trim()) {
    return {
      ok: false,
      code: "webui_project_binding_incomplete",
      message: `WebUI Project binding ${binding.id} is missing stable remote project key or URL.`,
    };
  }
  if (input.expectedBrowserProfileId && binding.browserProfileId !== input.expectedBrowserProfileId) {
    return {
      ok: false,
      code: "webui_project_profile_mismatch",
      message: `WebUI Project binding ${binding.id} belongs to browser profile "${binding.browserProfileId}", not "${input.expectedBrowserProfileId}".`,
    };
  }
  const expectedProjectId = input.expectedWorkspaceProjectId
    ?? (input.workSessionId ? resolveWorkSessionProjectId(input.database, input.workSessionId) : undefined);
  if (expectedProjectId && binding.workspaceProjectId !== expectedProjectId) {
    return {
      ok: false,
      code: "webui_project_local_mismatch",
      message: `WebUI Project binding ${binding.id} belongs to local project "${binding.workspaceProjectId}", not "${expectedProjectId}".`,
    };
  }
  const profile = input.database.db.select().from(reviewBrowserProfiles)
    .where(eq(reviewBrowserProfiles.id, binding.browserProfileId))
    .get();
  if (!profile) {
    return {
      ok: false,
      code: "webui_profile_missing",
      message: `Browser profile "${binding.browserProfileId}" for binding ${binding.id} does not exist.`,
    };
  }
  if (binding.verifiedAuthRevision === undefined || binding.verifiedAuthRevision !== profile.authRevision) {
    return {
      ok: false,
      code: "webui_project_auth_revision_stale",
      message: `WebUI Project binding ${binding.id} verified auth revision (${binding.verifiedAuthRevision ?? "none"}) does not match profile auth revision (${profile.authRevision}); re-verification required.`,
    };
  }
  // Account-identity enforcement: automatic supervision requires positively verified,
  // matching account identity on both browser profile and Project binding.
  const profileAccountVerified = profile.accountIdentityAssurance === "verified" && Boolean(profile.accountIdentitySha256);
  const bindingAccountVerified = binding.accountIdentityAssurance === "verified" && Boolean(binding.verifiedAccountIdentitySha256);
  if (input.requireVerifiedAccountIdentity !== false) {
    if (!profileAccountVerified || !bindingAccountVerified) {
      return {
        ok: false,
        code: "webui_account_identity_unverified",
        message: `WebUI Project binding ${binding.id} or browser profile "${binding.browserProfileId}" does not have a positively verified account identity; re-verify in browser first.`,
      };
    }
    if (profile.accountIdentitySha256 !== binding.verifiedAccountIdentitySha256) {
      return {
        ok: false,
        code: "webui_project_account_mismatch",
        message: `WebUI Project binding ${binding.id} verified account identity does not match current browser profile account; re-verification required.`,
      };
    }
  } else if (
    profile.accountIdentitySha256
    && binding.verifiedAccountIdentitySha256
    && profile.accountIdentitySha256 !== binding.verifiedAccountIdentitySha256
  ) {
    return {
      ok: false,
      code: "webui_project_account_mismatch",
      message: `WebUI Project binding ${binding.id} verified account identity does not match current browser profile account; re-verification required.`,
    };
  }
  if (input.requireVerifiedIsolation !== false) {
    const isolated = (binding.memoryMode === "project_only" || binding.memoryMode === "memory_disabled")
      && binding.contextIsolationAssurance === "verified";
    if (!isolated) {
      return {
        ok: false,
        code: "webui_project_memory_not_isolated",
        message: `WebUI Project binding ${binding.id} does not satisfy verified Project-only isolation (memoryMode=${binding.memoryMode}, assurance=${binding.contextIsolationAssurance}).`,
      };
    }
  }
  // Item #3: Automatic WebUI supervision defaults to private-only unless explicitly overridden.
  if (input.requirePrivateSharing !== false && binding.sharingStatus !== "private") {
    return {
      ok: false,
      code: binding.sharingStatus === "shared" ? "shared_project_not_allowed" : "sharing_status_unverified",
      message: `WebUI Project binding ${binding.id} sharing status is "${binding.sharingStatus}"; private Project required for automatic WebUI supervision.`,
    };
  }
  // Ensure the binding row has not been concurrently tombstoned.
  const currentRow = input.database.db.select({ status: webuiProjectBindings.status })
    .from(webuiProjectBindings)
    .where(eq(webuiProjectBindings.id, binding.id))
    .get();
  if (!currentRow || currentRow.status !== "active") {
    return {
      ok: false,
      code: "webui_project_binding_unavailable",
      message: `WebUI Project binding ${binding.id} is no longer active.`,
    };
  }
  return { ok: true, binding, profileAuthRevision: profile.authRevision };
}
