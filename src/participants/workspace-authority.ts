/**
 * Single centralized workspace-scope authority for federated participants (F-003, F-018).
 *
 * Security invariants:
 * - Absence of a workspace grant (`{ kind: "none" }`) NEVER means unrestricted access.
 * - `{ kind: "all_authorized" }` NEVER bypasses underlying principal workspace
 *   authorization: runtime authorization ALWAYS evaluates the intersection of
 *   `participant.workspaceScope` AND `principalAuthorizedWorkspaceIds`.
 * - Durable `projectId` / `canonicalRoot` matches are supported alongside
 *   `workspaceId` so workspace grants survive workspace-session replacement or
 *   worktree recreation without losing least-privilege scoping.
 */
import type { ConnectionContext } from "../mcp/connection-context.js";
import type { Workspace, WorkspaceRegistry } from "../workspaces.js";
import { ParticipantError, type ParticipantWorkspaceScope } from "./types.js";
export type { ParticipantWorkspaceScope } from "./types.js";

export interface WorkspaceScopeInput {
  workspaceScopeKind?: "none" | "selected" | "all_authorized";
  allowedWorkspaceIds?: readonly string[];
}

export interface WorkspaceAccessTarget {
  workspaceId: string;
  projectId?: string;
  canonicalRoot?: string;
}

export interface WorkspaceAccessOptions {
  /**
   * ONLY for read-only operator directory listing (`list_participants`) when
   * filtering registered participants without a specific principal workspace set.
   * NEVER set true on execution, review, delegation, or mutation authorization.
   */
  allowOperatorDirectoryListing?: boolean;
}

/**
 * Normalize an operator workspace grant into a discriminated least-privilege
 * `ParticipantWorkspaceScope`. An empty `allowedWorkspaceIds` array without an
 * explicit `workspaceScopeKind: "all_authorized"` ALWAYS resolves to `none`.
 */
export function normalizeParticipantWorkspaceScope(input?: WorkspaceScopeInput): ParticipantWorkspaceScope {
  const kind = input?.workspaceScopeKind;
  const ids = [...new Set((input?.allowedWorkspaceIds ?? []).map((w) => w.trim()).filter(Boolean))].sort();
  if (kind === "all_authorized") {
    return { kind: "all_authorized" };
  }
  if (kind === "none") {
    return { kind: "none" };
  }
  if (ids.length > 0) {
    return { kind: "selected", workspaceIds: ids };
  }
  return { kind: "none" };
}

/** Reconstruct the discriminated scope from persisted SQLite columns. */
export function workspaceScopeFromPersisted(
  scopeKind: string | null | undefined,
  workspaceIds: readonly string[],
): ParticipantWorkspaceScope {
  const cleanIds = [...new Set(workspaceIds.map((w) => w.trim()).filter(Boolean))].sort();
  if (scopeKind === "all_authorized") return { kind: "all_authorized" };
  if (scopeKind === "selected" && cleanIds.length > 0) return { kind: "selected", workspaceIds: cleanIds };
  return { kind: "none" };
}

function candidateWorkspaceKeys(target: string | WorkspaceAccessTarget): string[] {
  if (typeof target === "string") {
    const trimmed = target.trim();
    return trimmed ? [trimmed] : [];
  }
  const out: string[] = [];
  const wsId = target.workspaceId.trim();
  if (wsId) out.push(wsId);
  const projectId = target.projectId?.trim();
  if (projectId) out.push(projectId, `project:${projectId}`);
  const root = target.canonicalRoot?.trim();
  if (root) out.push(root, `root:${root}`);
  return out;
}

function setMatchesAny(allowed: ReadonlySet<string>, keys: readonly string[]): boolean {
  for (const key of keys) {
    if (allowed.has(key)) return true;
  }
  return false;
}

/**
 * Resolve the durable workspace authorization set for the underlying principal
 * from the active `WorkspaceRegistry` and connection context (F-018).
 * - If the connection is a peer with `peerGrantedRoots`, ONLY workspaces whose
 *   canonical root / sourceRoot lies within those granted roots are authorized.
 * - For authenticated owner/local workspaces, returns all active workspace IDs
 *   (plus their durable projectId/root keys) registered under `allowedRoots`.
 */
export type WorkspaceLookupLike = Pick<WorkspaceRegistry, "getWorkspace"> & {
  listWorkspaces?: () => Workspace[];
};

export function resolvePrincipalAuthorizedWorkspaces(
  workspaces: WorkspaceLookupLike | undefined,
  workspaceId: string,
  connectionContext?: Pick<ConnectionContext, "authenticatedRole" | "peerGrantedRoots">,
): { target: WorkspaceAccessTarget; principalAuthorizedWorkspaceIds: ReadonlySet<string> } {
  const allowed = new Set<string>();
  let target: WorkspaceAccessTarget = { workspaceId: workspaceId.trim() };
  if (!workspaces) {
    return { target, principalAuthorizedWorkspaceIds: allowed };
  }

  let targetWorkspace: Workspace | undefined;
  try {
    targetWorkspace = workspaces.getWorkspace(workspaceId);
  } catch {
    targetWorkspace = undefined;
  }
  if (targetWorkspace) {
    target = {
      workspaceId: targetWorkspace.id,
      ...(targetWorkspace.projectId ? { projectId: targetWorkspace.projectId } : {}),
      canonicalRoot: targetWorkspace.sourceRoot ?? targetWorkspace.root,
    };
  }

  const peerRoots = connectionContext?.authenticatedRole === "peer"
    ? (connectionContext.peerGrantedRoots ?? [])
    : undefined;
  const workspacePermittedByPrincipal = (ws: Workspace): boolean => {
    if (!peerRoots) return true;
    const candidateRoot = ws.sourceRoot ?? ws.root;
    return peerRoots.some((root) => candidateRoot === root || candidateRoot.startsWith(`${root}/`));
  };

  const listed: Workspace[] = typeof workspaces.listWorkspaces === "function" ? workspaces.listWorkspaces() : [];
  const allWorkspaces: Workspace[] = targetWorkspace && !listed.some((w: Workspace) => w.id === targetWorkspace!.id)
    ? [...listed, targetWorkspace]
    : listed;

  for (const ws of allWorkspaces) {
    if (!workspacePermittedByPrincipal(ws)) continue;
    allowed.add(ws.id);
    if (ws.projectId) {
      allowed.add(ws.projectId);
      allowed.add(`project:${ws.projectId}`);
    }
    const root = ws.sourceRoot ?? ws.root;
    if (root) {
      allowed.add(root);
      allowed.add(`root:${root}`);
    }
  }
  return { target, principalAuthorizedWorkspaceIds: allowed };
}

/**
 * Pure predicate: is `target` authorized by BOTH `scope` AND
 * `principalAuthorizedWorkspaceIds` (F-018)?
 *
 * Fail-closed invariants:
 * - `scope.kind === "none"` -> always `false`.
 * - If `principalAuthorizedWorkspaceIds` is provided, target MUST belong to it.
 * - If `scope.kind === "all_authorized"` and `principalAuthorizedWorkspaceIds`
 *   is omitted, fails closed (`false`) unless `allowOperatorDirectoryListing`
 *   is explicitly set for read-only listing.
 */
export function canParticipantAccessWorkspace(
  scope: ParticipantWorkspaceScope,
  target: string | WorkspaceAccessTarget,
  principalAuthorizedWorkspaceIds?: ReadonlySet<string>,
  options?: WorkspaceAccessOptions,
): boolean {
  const keys = candidateWorkspaceKeys(target);
  if (keys.length === 0) return false;
  if (scope.kind === "none") return false;

  if (principalAuthorizedWorkspaceIds !== undefined) {
    if (!setMatchesAny(principalAuthorizedWorkspaceIds, keys)) {
      return false;
    }
  } else if (scope.kind === "all_authorized" && !options?.allowOperatorDirectoryListing) {
    // F-018: `all_authorized` MUST NEVER bypass underlying principal authorization
    // when no principal authorization boundary was supplied.
    return false;
  }

  if (scope.kind === "all_authorized") return true;
  const scopeSet = new Set(scope.workspaceIds);
  return setMatchesAny(scopeSet, keys);
}

/** Throwing guard consumed by participant stores, delegation, and MCP tool handlers. */
export function assertParticipantWorkspaceAuthorized(input: {
  participantId: string;
  scope: ParticipantWorkspaceScope;
  workspaceId: string;
  projectId?: string;
  canonicalRoot?: string;
  principalAuthorizedWorkspaceIds?: ReadonlySet<string>;
}): void {
  const target: WorkspaceAccessTarget = {
    workspaceId: input.workspaceId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.canonicalRoot ? { canonicalRoot: input.canonicalRoot } : {}),
  };
  if (!canParticipantAccessWorkspace(input.scope, target, input.principalAuthorizedWorkspaceIds)) {
    const detail = input.scope.kind === "none"
      ? "has no workspace grants (scope=none)"
      : input.scope.kind === "all_authorized" && input.principalAuthorizedWorkspaceIds === undefined
        ? "requires an explicit principal workspace authorization boundary (all_authorized cannot bypass principal bounds)"
        : `is not authorized for workspace ${input.workspaceId}`;
    throw new ParticipantError(
      `Participant ${input.participantId} ${detail}.`,
      "workspace_denied",
      403,
    );
  }
}
