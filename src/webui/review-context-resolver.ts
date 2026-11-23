/**
 * Canonical workspace -> WebUI Project / review-context resolver.
 *
 * Single authority consumed by:
 *   - ReviewRoutePlanner (`src/bridge/dispatch/review-route-planner.ts`)
 *   - configure_review_loop (`src/bridge/handoff-tools/route-tools.ts`)
 *   - WebUiReviewBootstrap (`src/webui-projects/bootstrap.ts`)
 *   - Qualification tools (`src/bridge/qualification-tools.ts`)
 *
 * Enforces the prefer-existing-binding policy:
 *  - 1 active verified private isolated binding -> return it automatically
 *    with `recommendedConversationMode: "persistent_project_thread"`.
 *  - 0 non-tombstoned bindings -> return `hasExistingVerifiedBinding: false`
 *    without auto-manufacturing a remote WebUI project.
 *  - >1 plausible non-tombstoned bindings -> fail closed with an actionable
 *    `webui_project_binding_ambiguous` error (never pick "latest").
 *  - 1 non-active or invalid binding -> fail closed with the exact validation code.
 */
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewBrowserProfiles, workspaceProjects, workspaceSessions } from "../db/schema.js";
import { createWebUiProjectBindingStore } from "../webui-projects/store.js";
import { validateRouteProjectBinding } from "../webui-projects/validation.js";
import type {
  WebUiConversationMode,
  WebUiProjectProvider,
} from "../webui-projects/types.js";

export type ReviewTransportChoice = "mcp_app" | "native_cdp" | "manual";

export interface ResolveReviewContextInput {
  database: DatabaseHandle;
  workspaceSessionId: string;
  requestedProvider?: WebUiProjectProvider;
  requestedTransport?: ReviewTransportChoice;
  actingPrincipalId?: string;
  requireVerifiedIsolation?: boolean;
  requirePrivateSharing?: boolean;
  requireVerifiedAccountIdentity?: boolean;
}

export interface ResolvedProjectBindingRef {
  id: string;
  revision: number;
  contextPolicyVersion: number;
  contextSha256: string;
  webuiProjectKey?: string;
  webuiProjectUrl?: string;
  projectFingerprint?: string;
}

export interface ResolvedWorkspaceReviewContext {
  workspaceSessionId: string;
  workspaceProjectId: string;
  hasExistingVerifiedBinding: boolean;
  provider?: WebUiProjectProvider;
  browserProfileId?: string;
  projectBinding?: ResolvedProjectBindingRef;
  /** Compatibility flat projections matching existing callers. */
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
  webuiProjectKey?: string;
  webuiProjectUrl?: string;
  projectFingerprint?: string;
  contextPolicyVersion?: number;
  contextPolicySha256?: string;
  profileAuthRevision?: number;
  recommendedConversationMode: WebUiConversationMode;
  recommendedTransport: ReviewTransportChoice;
}

export type ResolveReviewContextResult =
  | { ok: true; context: ResolvedWorkspaceReviewContext }
  | {
    ok: false;
    code:
      | "workspace_session_not_found"
      | "workspace_project_missing"
      | "webui_project_binding_ambiguous"
      | string;
    message: string;
    workspaceProjectId?: string;
    candidateBindingIds?: string[];
    bindingId?: string;
  };

export function resolveWorkspaceProjectIdForSession(
  database: DatabaseHandle,
  workspaceSessionId: string,
): { ok: true; workspaceProjectId: string } | { ok: false; code: "workspace_session_not_found" | "workspace_project_missing"; message: string } {
  const ws = database.db.select({
    id: workspaceSessions.id,
    projectId: workspaceSessions.projectId,
    root: workspaceSessions.root,
  }).from(workspaceSessions)
    .where(eq(workspaceSessions.id, workspaceSessionId))
    .get();
  if (!ws) {
    return {
      ok: false,
      code: "workspace_session_not_found",
      message: `Unknown workspace session: ${workspaceSessionId}`,
    };
  }
  let workspaceProjectId = ws.projectId ?? undefined;
  if (!workspaceProjectId && ws.root) {
    workspaceProjectId = database.db.select({ id: workspaceProjects.id })
      .from(workspaceProjects)
      .where(eq(workspaceProjects.canonicalRoot, ws.root))
      .get()?.id;
  }
  if (!workspaceProjectId) {
    return {
      ok: false,
      code: "workspace_project_missing",
      message: `Workspace session ${workspaceSessionId} has no durable workspace_projects record.`,
    };
  }
  return { ok: true, workspaceProjectId };
}

export function resolveReviewContextForWorkspace(
  input: ResolveReviewContextInput,
): ResolveReviewContextResult {
  const projectResolution = resolveWorkspaceProjectIdForSession(input.database, input.workspaceSessionId);
  if (!projectResolution.ok) return projectResolution;
  const { workspaceProjectId } = projectResolution;

  const requestedProvider = input.requestedProvider?.trim().toLowerCase() as WebUiProjectProvider | undefined;
  const store = createWebUiProjectBindingStore(input.database);
  const allLive = store.listForWorkspaceProject(workspaceProjectId, { includeTombstones: false });
  const matching = requestedProvider
    ? allLive.filter((b) => (b.provider ?? "chatgpt").trim().toLowerCase() === requestedProvider)
    : allLive;

  if (matching.length > 1) {
    const summary = matching
      .map((b) => `${b.id}(provider=${b.provider},profile=${b.browserProfileId},status=${b.status})`)
      .join(", ");
    return {
      ok: false,
      code: "webui_project_binding_ambiguous",
      message: `Ambiguous WebUI project bindings for workspace project ${workspaceProjectId}: found ${matching.length} non-tombstoned bindings [${summary}]. Specify provider/binding explicitly or detach conflicting bindings.`,
      workspaceProjectId,
      candidateBindingIds: matching.map((b) => b.id),
    };
  }

  if (matching.length === 0) {
    return {
      ok: true,
      context: {
        workspaceSessionId: input.workspaceSessionId,
        workspaceProjectId,
        hasExistingVerifiedBinding: false,
        ...(requestedProvider ? { provider: requestedProvider } : {}),
        recommendedConversationMode: "isolated_review",
        recommendedTransport: input.requestedTransport ?? "mcp_app",
      },
    };
  }

  const candidate = matching[0]!;
  const validated = validateRouteProjectBinding({
    database: input.database,
    bindingId: candidate.id,
    expectedBindingRevision: candidate.revision,
    expectedBrowserProfileId: candidate.browserProfileId,
    expectedWorkspaceProjectId: workspaceProjectId,
    requireVerifiedIsolation: input.requireVerifiedIsolation ?? true,
    requirePrivateSharing: input.requirePrivateSharing ?? true,
    requireVerifiedAccountIdentity: input.requireVerifiedAccountIdentity,
  });
  if (!validated.ok) {
    return {
      ok: false,
      code: validated.code,
      message: validated.message,
      workspaceProjectId,
      bindingId: candidate.id,
    };
  }

  const actingPrincipal = input.actingPrincipalId?.trim();
  if (actingPrincipal) {
    const profile = input.database.db.select({ ownerPrincipalId: reviewBrowserProfiles.ownerPrincipalId })
      .from(reviewBrowserProfiles)
      .where(eq(reviewBrowserProfiles.id, validated.binding.browserProfileId))
      .get();
    if (!profile || profile.ownerPrincipalId !== actingPrincipal) {
      return {
        ok: false,
        code: "webui_profile_forbidden",
        message: `Browser profile ${validated.binding.browserProfileId} is not owned by principal ${actingPrincipal}.`,
        workspaceProjectId,
        bindingId: validated.binding.id,
      };
    }
  }

  return {
    ok: true,
    context: {
      workspaceSessionId: input.workspaceSessionId,
      workspaceProjectId,
      hasExistingVerifiedBinding: true,
      provider: validated.binding.provider,
      browserProfileId: validated.binding.browserProfileId,
      projectBinding: {
        id: validated.binding.id,
        revision: validated.binding.revision,
        contextPolicyVersion: validated.binding.contextPolicyVersion,
        contextSha256: validated.binding.contextPolicySha256,
        webuiProjectKey: validated.binding.webuiProjectKey,
        webuiProjectUrl: validated.binding.webuiProjectUrl,
        projectFingerprint: validated.binding.projectFingerprint,
      },
      webuiProjectBindingId: validated.binding.id,
      webuiProjectBindingRevision: validated.binding.revision,
      webuiProjectKey: validated.binding.webuiProjectKey,
      webuiProjectUrl: validated.binding.webuiProjectUrl,
      projectFingerprint: validated.binding.projectFingerprint,
      contextPolicyVersion: validated.binding.contextPolicyVersion,
      contextPolicySha256: validated.binding.contextPolicySha256,
      profileAuthRevision: validated.profileAuthRevision,
      recommendedConversationMode: "persistent_project_thread",
      recommendedTransport: input.requestedTransport ?? "native_cdp",
    },
  };
}
