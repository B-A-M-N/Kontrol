/**
 * Shared origin-authority verification for MCP submitting clients (P0-2).
 *
 * Enforces exact submitting-origin identity before workspace diff reads,
 * waiter attachment, feedback return, delivery claims, or review submission.
 * Never accepts bare sessionId, declared display labels, provider/model
 * strings, OAuth client names, or shared principals alone as same-agent proof.
 */
import type { BridgeConfig } from "../bridge/context.js";
import { isReviewer, livePrincipalId } from "../bridge/shared.js";
import { currentMcpRequestContext } from "../mcp/request-context.js";
import { shouldTolerateMissingTable } from "../db/schema-state.js";
import { createMcpOriginStore, type VerifyOriginProofResult } from "./origin-store.js";
import type { McpClientOrigin } from "./types.js";

export interface PresentedClientOriginArgs {
  originId?: string;
  originResumeToken?: string;
}

/**
 * Derive a server-trusted unique instance identifier for the current live MCP
 * connection when available. Uses explicit server-set `connectorInstanceId` or
 * the unique server-assigned `transportSessionId` / `mcpSessionId` of THIS
 * specific live transport (never client-supplied headers or shared principals).
 */
export function resolveLiveConnectorInstanceId(config: Pick<BridgeConfig, "connectionContext" | "connectionMcpSessionId">): string | undefined {
  const ctx = config.connectionContext;
  if (ctx?.connectorInstanceId?.trim()) return ctx.connectorInstanceId.trim();
  const sid = ctx?.transportSessionId ?? ctx?.mcpSessionId ?? config.connectionMcpSessionId;
  return sid?.trim() ? `mcp-transport:${sid.trim()}` : undefined;
}

export type OriginAuthorizationDecision =
  | { ok: true; enforced: false }
  | { ok: true; enforced: true; origin: McpClientOrigin; verifiedVia: "connector_instance" | "resume_credential" }
  | { ok: false; code: string; message: string };

/**
 * Authorize an ordinary MCP client connection against a work session's durable
 * server-owned origin binding.
 * - Managed workers (`principalRole === "worker"`), federated participants,
 *   and authenticated reviewers keep their own independent fences.
 * - If the session has an `activeOriginId` / `authorOriginId`, an ordinary
 *   client MUST prove exact same-agent continuity via unique connector instance
 *   or valid host-held resume credential.
 */
export function authorizeMcpOriginForSession(
  config: Pick<BridgeConfig, "db" | "workSessions" | "principalRole" | "principalId" | "connectionContext" | "connectionMcpSessionId">,
  workSessionId: string,
  presented?: PresentedClientOriginArgs,
): OriginAuthorizationDecision {
  if (!config.db) return { ok: true, enforced: false };
  if (
    config.principalRole === "worker"
    || isReviewer(config.principalRole)
    || Boolean(config.connectionContext?.authenticatedParticipant)
  ) {
    return { ok: true, enforced: false };
  }

  const session = config.workSessions.get(workSessionId);
  if (!session) return { ok: true, enforced: false };
  const activeOriginId = session.activeOriginId ?? session.authorOriginId;
  if (!activeOriginId) return { ok: true, enforced: false };

  const store = createMcpOriginStore(config.db);
  const reqCtx = currentMcpRequestContext();
  const presentedOriginId = presented?.originId?.trim()
    || reqCtx?.presentedOriginId?.trim()
    || config.connectionContext?.presentedOriginId?.trim()
    || undefined;
  const presentedResumeToken = presented?.originResumeToken?.trim()
    || reqCtx?.presentedOriginResumeToken?.trim()
    || config.connectionContext?.presentedOriginResumeToken?.trim()
    || undefined;

  // If the caller explicitly presented an originId that differs from the
  // session's current activeOriginId, check whether it was transferred or revoked
  // so stale sources receive an explicit `origin_transferred` / `origin_revoked`
  // error instead of a generic mismatch.
  if (presentedOriginId && presentedOriginId !== activeOriginId) {
    const presentedRecord = store.getOrigin(presentedOriginId);
    if (presentedRecord?.workSessionId === workSessionId && presentedRecord.status === "transferred") {
      return {
        ok: false,
        code: "origin_transferred",
        message: `Origin ${presentedOriginId} has been transferred and no longer has claim, renewal, write, or submission authority on session ${workSessionId}.`,
      };
    }
    if (presentedRecord?.workSessionId === workSessionId && presentedRecord.status === "revoked") {
      return {
        ok: false,
        code: "origin_revoked",
        message: `Origin ${presentedOriginId} has been revoked on session ${workSessionId}.`,
      };
    }
    return {
      ok: false,
      code: "origin_mismatch",
      message: `Presented origin ${presentedOriginId} is not the active origin for work session ${workSessionId}.`,
    };
  }

  const principalId = livePrincipalId(config) ?? config.principalId;
  const connectorInstanceId = resolveLiveConnectorInstanceId(config);
  const verified: VerifyOriginProofResult = store.verifyOriginProof(activeOriginId, {
    authenticatedPrincipalId: principalId,
    connectorInstanceId,
    originId: presentedOriginId ?? activeOriginId,
    resumeToken: presentedResumeToken,
  });

  if (!verified.ok) {
    return { ok: false, code: verified.code, message: verified.message };
  }
  if (
    session.activeOriginGeneration !== undefined
    && verified.origin.bindingGeneration !== session.activeOriginGeneration
  ) {
    return {
      ok: false,
      code: "origin_generation_stale",
      message: `Origin ${verified.origin.id} generation ${verified.origin.bindingGeneration} does not match active session generation ${session.activeOriginGeneration}.`,
    };
  }
  return {
    ok: true,
    enforced: true,
    origin: verified.origin,
    verifiedVia: verified.verifiedVia,
  };
}

/**
 * Item D: Enforce active MCP submitting-origin authority AND active editing
 * lease on Kontrol-mediated workspace mutations & process execution (`write`,
 * `edit`, `staged_file_write`, `apply_patch`, `bash`, `exec_command`,
 * `write_stdin`) whenever an active reviewed MCP-origin work session owns
 * the workspace.
 *
 * Guarantees:
 * - A transferred or revoked Origin A cannot mutate workspace files or run
 *   commands even if it still shares the same user principal or workspaceId.
 * - During `changes_requested` / `resuming` on an MCP-origin session, mutations
 *   require an active, unexpired editing lease (`claimed` / `acknowledged`)
 *   held by the caller's verified origin and current generation.
 */
export function enforceActiveOriginMutationAuthority(params: {
  db?: import("../db/client.js").DatabaseHandle;
  workSessions?: import("../work-sessions.js").WorkSessionManager;
  connectionContext?: import("../mcp/connection-context.js").ConnectionContext;
  workspaceId: string;
  activeWorkSessionId?: string;
}): { ok: true } | { ok: false; code: string; message: string } {
  const { db, workSessions, connectionContext, workspaceId, activeWorkSessionId } = params;
  if (!db || !workSessions || !connectionContext) return { ok: true };
  if (
    connectionContext.authenticatedRole === "worker"
    || connectionContext.authenticatedRole === "peer"
    || isReviewer(connectionContext.authenticatedRole)
    || Boolean(connectionContext.authenticatedParticipant)
  ) {
    return { ok: true };
  }

  // Find either the connection's active work session OR any live (non-terminal)
  // MCP-origin work session bound to this workspace.
  const candidateSessions: import("../work-sessions/types.js").WorkSession[] = [];
  if (activeWorkSessionId) {
    const active = workSessions.get(activeWorkSessionId);
    if (active && active.workspaceSessionId === workspaceId) {
      candidateSessions.push(active);
    }
  }
  // Resolve explicit origin or bound active session FIRST so terminal reviewed
  // sessions (including `completed` and `failed_protocol`) are NEVER bypassed
  // by the zero-live-session early return.
  const TERMINAL_OR_NON_WRITABLE = new Set([
    "approved",
    "rejected",
    "cancelled",
    "failed",
    "cancelling",
    "completed",
    "failed_protocol",
  ]);
  const reqCtx = currentMcpRequestContext();
  const explicitOriginId = reqCtx?.presentedOriginId?.trim() || connectionContext.presentedOriginId?.trim();
  let explicitTargetSession: import("../work-sessions/types.js").WorkSession | undefined;
  if (explicitOriginId) {
    const origRecord = createMcpOriginStore(db).getOrigin(explicitOriginId);
    if (origRecord && origRecord.workspaceSessionId === workspaceId) {
      explicitTargetSession = workSessions.get(origRecord.workSessionId);
    }
  }
  if (!explicitTargetSession && activeWorkSessionId) {
    const boundActive = workSessions.get(activeWorkSessionId);
    if (
      boundActive
      && boundActive.workspaceSessionId === workspaceId
      && Boolean(boundActive.activeOriginId ?? boundActive.authorOriginId)
      && (boundActive.workflowMode === "kontrol_enforced" || boundActive.completionPolicy !== "agent_completion")
    ) {
      explicitTargetSession = boundActive;
    }
  }
  if (explicitTargetSession && TERMINAL_OR_NON_WRITABLE.has(explicitTargetSession.status)) {
    return {
      ok: false,
      code: "origin_session_not_writable",
      message: `Work session ${explicitTargetSession.id} is ${explicitTargetSession.status} and cannot accept workspace mutations.`,
    };
  }

  // Corrective Review 95884e88 Item 4: Bind workspace editing strictly to the
  // owning reviewed MCP-origin session — NEVER guess by `order by updated_at desc`
  // when multiple active reviewed MCP-origin sessions coexist on the same workspace.
  const activeRows = db.sqlite.prepare(`
    select id
      from work_sessions
     where workspace_session_id = ?
       and status not in ('drafting', 'approved', 'rejected', 'cancelled', 'failed', 'completed', 'failed_protocol')
       and (active_origin_id is not null or author_origin_id is not null)
       and (workflow_mode = 'kontrol_enforced' or completion_policy != 'agent_completion')
     order by updated_at desc
  `).all(workspaceId) as Array<{ id: string }>;

  const liveOriginSessions: import("../work-sessions/types.js").WorkSession[] = [];
  for (const r of activeRows) {
    const wsSession = workSessions.get(r.id);
    if (wsSession && wsSession.status !== "drafting" && Boolean(wsSession.activeOriginId ?? wsSession.authorOriginId)) {
      liveOriginSessions.push(wsSession);
    }
  }
  if (liveOriginSessions.length === 0) return { ok: true };

  // Resolve target session strictly:
  // 1. If the caller explicitly presented an originId (via header or connectionContext),
  //    bind to the exact session owning that origin (even if transferred/revoked -> fail closed!).
  let targetSession: import("../work-sessions/types.js").WorkSession | undefined = explicitTargetSession;
  // 2. Otherwise use activeWorkSessionId if it is one of the live reviewed sessions on this workspace.
  if (!targetSession && activeWorkSessionId) {
    const active = workSessions.get(activeWorkSessionId);
    if (
      active
      && active.workspaceSessionId === workspaceId
      && active.status !== "drafting"
      && Boolean(active.activeOriginId ?? active.authorOriginId)
      && (active.workflowMode === "kontrol_enforced" || active.completionPolicy !== "agent_completion")
    ) {
      targetSession = active;
    }
  }
  // 3. Otherwise, allow unambiguous resolution ONLY when exactly ONE live reviewed
  //    MCP-origin session exists on this workspace. Multiple overlapping reviewed
  //    sessions without an explicit session/origin binding MUST fail closed!
  if (!targetSession) {
    if (liveOriginSessions.length > 1) {
      // Check if the live connectorInstanceId uniquely identifies ONE active origin among them.
      const connId = resolveLiveConnectorInstanceId({
        connectionContext,
        connectionMcpSessionId: connectionContext.mcpSessionId,
      });
      const originStore = createMcpOriginStore(db);
      const matchingByConnector = connId
        ? liveOriginSessions.filter((s) => {
            const aid = s.activeOriginId ?? s.authorOriginId;
            const orig = aid ? originStore.getOrigin(aid) : undefined;
            return orig?.status === "active" && orig.connectorInstanceId === connId;
          })
        : [];
      if (matchingByConnector.length === 1) {
        targetSession = matchingByConnector[0]!;
      } else {
        return {
          ok: false,
          code: "ambiguous_origin_workspace_session",
          message: `Workspace ${workspaceId} has ${liveOriginSessions.length} active reviewed MCP-origin sessions; bind an explicit session or origin header before mutating.`,
        };
      }
    } else {
      targetSession = liveOriginSessions[0]!;
    }
  }

  // If the bound active session is terminal or no longer the live owner, refuse stale mutations.
  if (TERMINAL_OR_NON_WRITABLE.has(targetSession.status)) {
    return {
      ok: false,
      code: "origin_session_not_writable",
      message: `Work session ${targetSession.id} is ${targetSession.status} and cannot accept workspace mutations.`,
    };
  }

  const auth = authorizeMcpOriginForSession(
    {
      db,
      workSessions,
      principalRole: connectionContext.authenticatedRole ?? "client",
      principalId: connectionContext.authenticatedPrincipalId,
      connectionContext,
      connectionMcpSessionId: connectionContext.mcpSessionId,
    },
    targetSession.id,
  );
  if (!auth.ok) {
    return { ok: false, code: auth.code, message: auth.message };
  }
  if (!auth.enforced) return { ok: true };

  // Corrective Review 95884e88 Item 4: Immediately freeze source mutations if an
  // active `quiescing_source` transfer intent targets this origin!
  try {
    const quiescingIntent = db.sqlite.prepare(`
      select id from origin_transfer_intents
       where work_session_id = ?
         and from_origin_id = ?
         and state = 'quiescing_source'
       limit 1
    `).get(targetSession.id, auth.origin.id) as { id: string } | undefined;
    if (quiescingIntent) {
      return {
        ok: false,
        code: "origin_transfer_quiescing",
        message: `Workspace mutation refused for session ${targetSession.id}: origin ${auth.origin.id} is frozen for parked transfer ${quiescingIntent.id}.`,
      };
    }
  } catch (err) {
    if (!shouldTolerateMissingTable(db, err, "origin_transfer_intents", 166)) {
      throw err;
    }
  }

  // Corrective Review 95884e88 Item 4: While a reviewed MCP-origin session is in
  // `changes_requested` or `resuming`, join active feedback, current continuation,
  // review epoch, origin generation, AND unexpired inbox claim generation!
  if (targetSession.status === "changes_requested" || targetSession.status === "resuming") {
    const nowIso = new Date().toISOString();
    const latestFeedback = workSessions.getLatestFeedback?.(targetSession.id) ?? targetSession.latestFeedback;
    const activeLease = db.sqlite.prepare(`
      select i.id as deliveryId, i.claim_expires_at as claimExpiresAt
        from origin_return_inbox i
        join continuations c on c.id = i.continuation_id
       where i.work_session_id = ?
         and i.kind = 'continuation'
         and i.destination_origin_id = ?
         and i.destination_generation = ?
         and i.claimed_by_origin_id = ?
         and i.status in ('claimed', 'acknowledged')
         and i.claim_expires_at is not null
         and i.claim_expires_at > ?
         and c.session_id = i.work_session_id
         and c.status in ('pending', 'claimed')
         and c.migration_conflict_group is null
         and c.review_epoch = ?
         and c.claim_generation = i.claim_generation
         and (? is null or c.review_id = ?)
       limit 1
    `).get(
      targetSession.id,
      auth.origin.id,
      auth.origin.bindingGeneration,
      auth.origin.id,
      nowIso,
      targetSession.reviewEpoch,
      latestFeedback?.verdict === "changes_requested" ? latestFeedback.id : null,
      latestFeedback?.verdict === "changes_requested" ? latestFeedback.id : null,
    ) as { deliveryId: string; claimExpiresAt: string } | undefined;
    if (!activeLease) {
      return {
        ok: false,
        code: "origin_editing_lease_required",
        message: `Workspace mutation refused for session ${targetSession.id}: origin ${auth.origin.id} (gen ${auth.origin.bindingGeneration}) does not hold an active unexpired editing lease bound to the current correction (epoch ${targetSession.reviewEpoch}). Call claim_review_work first.`,
      };
    }
  }
  return { ok: true };
}
