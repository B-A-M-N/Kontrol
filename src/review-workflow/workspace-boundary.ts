/**
 * Shared workspace-mutation boundary and checkout-lease fencing helpers
 * for review approval and provenance reassessment.
 */
import { realpath } from "node:fs/promises";
import { withFileMutationLock, workspaceMutationLockKey } from "../mutation-version.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import { WorkflowError } from "./types.js";

export interface ApprovalLeaseView {
  workSessionId: string;
  workspaceSessionId: string;
  leaseKind: string;
  ownerInstanceId?: string;
}

/**
 * Lease-fenced approval predicate. Re-evaluated both in preflight and inside
 * the atomic feedback SQLite transaction so no approval can slip past a lease
 * acquired during asynchronous snapshot or coverage validation.
 */
export function approvalLeaseBlock(
  lease: ApprovalLeaseView | undefined,
  sessionId: string,
  workspaceSessionId: string,
): string | undefined {
  if (!lease) return undefined;
  if (lease.leaseKind === "cleanup_pending") {
    return `Approval blocked: the checkout lease for this workspace is cleanup-pending (work session ${lease.workSessionId}); terminal cleanup must finish before approval.`;
  }
  if (lease.leaseKind === "peer_job") {
    return `Approval blocked: the checkout lease is a peer-job reservation (${lease.ownerInstanceId ?? lease.workSessionId}); the peer processor must release it before approval.`;
  }
  if (lease.leaseKind !== "modify") {
    return `Approval blocked: the checkout lease has an unrecognized kind (${lease.leaseKind}).`;
  }
  if (lease.workspaceSessionId !== workspaceSessionId) {
    return `Approval blocked: the checkout lease belongs to workspace ${lease.workspaceSessionId}, not ${workspaceSessionId}.`;
  }
  if (lease.workSessionId !== sessionId) {
    return `Approval blocked: the checkout lease is held by work session ${lease.workSessionId}, not the reviewed session ${sessionId}.`;
  }
  return undefined;
}

export async function resolveApprovalLeaseRoot(
  deps: { workSessions: any; workspaces?: WorkspaceRegistry },
  session: { id: string; workspaceSessionId: string },
): Promise<string | undefined> {
  if (!deps.workspaces || typeof deps.workspaces.getWorkspace !== "function"
    || typeof deps.workSessions.getActiveWorkspaceLease !== "function") return undefined;
  const ws = deps.workspaces.getWorkspace(session.workspaceSessionId);
  if (!ws?.root) return undefined;
  try {
    return await realpath(ws.root);
  } catch {
    throw new WorkflowError(
      `Cannot resolve the checkout root for session ${session.id}; approval is blocked until the workspace is available.`,
      "server_error",
      500,
    );
  }
}

export async function withWorkspaceBoundary<T>(
  deps: { workSessions: any; workspaces?: WorkspaceRegistry },
  sessionId: string,
  run: () => Promise<T>,
): Promise<T> {
  const session = deps.workSessions.get(sessionId);
  if (!session || !deps.workspaces || typeof deps.workspaces.getWorkspace !== "function") {
    return run();
  }
  let keys: string[] | undefined;
  try {
    const ws = deps.workspaces.getWorkspace(session.workspaceSessionId);
    if (ws?.root) {
      keys = [workspaceMutationLockKey(ws.root)];
      const canonical = await realpath(ws.root).catch(() => undefined);
      if (canonical && canonical !== ws.root) keys.push(workspaceMutationLockKey(canonical));
    }
  } catch {
    return run();
  }
  if (!keys) return run();
  return withFileMutationLock(keys, run);
}
