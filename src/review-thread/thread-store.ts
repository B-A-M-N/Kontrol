import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewRoutes, reviewThreads, reviewThreadActivations, reviewThreadMessages, reviewHandoffs } from "../db/schema.js";
import { ReviewerContextStore } from "../mcp/context-authority.js";

export interface ReviewThread {
  id: string;
  routeId: string;
  routeEpoch: number;
  workSessionId: string;
  ownerPrincipalId: string;
  installationId?: string;
  reviewerPrincipalId?: string;
  reviewerContextId?: string;
  hostKind: string;
  hostConversationId?: string;
  hostBindingVerified: boolean;
  browserProfileId?: string;
  browserGeneration?: number;
  conversationUrl?: string;
  conversationKey?: string;
  conversationFingerprint?: string;
  conversationBindingRevision?: number;
  conversationBindingStatus?: string;
  status: "pending_activation" | "active" | "paused" | "closed";
  maxRounds: number;
  revision: number;
  createdAt: string;
  activatedAt?: string;
  closedAt?: string;
}

function asThread(row: typeof reviewThreads.$inferSelect): ReviewThread {
  return {
    id: row.id,
    routeId: row.routeId,
    routeEpoch: row.routeEpoch,
    workSessionId: row.workSessionId,
    ownerPrincipalId: row.ownerPrincipalId,
    installationId: row.installationId ?? undefined,
    reviewerPrincipalId: row.reviewerPrincipalId ?? undefined,
    reviewerContextId: row.reviewerContextId ?? undefined,
    hostKind: row.hostKind,
    hostConversationId: row.hostConversationId ?? undefined,
    hostBindingVerified: row.hostBindingVerified,
    browserProfileId: row.browserProfileId ?? undefined,
    browserGeneration: row.browserGeneration ?? undefined,
    conversationUrl: row.conversationUrl ?? undefined,
    conversationKey: row.conversationKey ?? undefined,
    conversationFingerprint: row.conversationFingerprint ?? undefined,
    conversationBindingRevision: row.conversationBindingRevision ?? undefined,
    conversationBindingStatus: row.conversationBindingStatus ?? undefined,
    status: row.status as ReviewThread["status"],
    maxRounds: row.maxRounds,
    revision: row.revision,
    createdAt: row.createdAt,
    activatedAt: row.activatedAt ?? undefined,
    closedAt: row.closedAt ?? undefined,
  };
}

export interface ReviewThreadStore {
  getForRoute(routeId: string, routeEpoch: number): ReviewThread | undefined;
  getForContext(principalId: string, contextId: string): ReviewThread | undefined;
  listForContext(principalId: string, contextId: string): ReviewThread[];
  getById(threadId: string): ReviewThread | undefined;
  /**
   * Resolve the route and thread targeted by a still-valid activation grant
   * WITHOUT consuming it. Used as a preflight so caller-supplied workspace or
   * host identity can be validated before the one-time grant is burned.
   */
  getActivationTarget(input: { activationSecret: string; principalId: string }): ReviewThread | undefined;
  createActivation(input: { routeId: string; ownerPrincipalId: string; reviewerPrincipalId: string; ttlMs?: number }): { threadId: string; activationSecret: string; expiresAt: string };
  /**
   * Activate a thread, optionally restricted to an existing binding moving to
   * a distinct authenticated context (reattachOnly). `reattachOnly` fails
   * closed when the thread was never bound, or when the caller is not a
   * distinct context, so a recovery grant cannot fabricate a first binding.
   */
  activate(input: { activationSecret: string; principalId: string; contextId: string; hostKind?: string; hostConversationId?: string; reattachOnly?: boolean }): ReviewThread;
  /** Internal server-only automated transport binding for native_cdp routes (P0.27). */
  ensureAutomatedTransportBinding(input: {
    routeId: string;
    routeEpoch?: number;
    reviewerPrincipalId: "webui-reviewer";
    browserProfileId: string;
    installationId?: string;
  }): ReviewThread;
  /**
   * Bind an active interactive review thread for an `mcp_app` (or explicit
   * interactive) route directly to the calling authenticated reviewer's
   * server-issued principal and context before worker dispatch.
   *
   * Interactive MCP App threads surface reviews inside the active human
   * conversation and never claim to force an autonomous new model turn.
   */
  ensureInteractiveReviewThread(input: {
    routeId: string;
    routeEpoch?: number;
    reviewerPrincipalId: string;
    reviewerContextId: string;
    hostKind?: "mcp_app" | "kontrol_ui" | "chatgpt" | "external";
    installationId?: string;
  }): ReviewThread;
  setRouteStatus(routeId: string, routeEpoch: number, status: "active" | "paused" | "disabled" | "closed"): void;
  closeForSession(workSessionId: string): void;
  listMessages(threadId: string): Array<typeof reviewThreadMessages.$inferSelect>;
  queueAgentMessage(input: { threadId: string; agentMessageId: string; kind: "clarification_request" | "blocker" | "note"; title?: string; body?: string }): typeof reviewThreadMessages.$inferSelect | undefined;
  queueSupervisorDecision(input: { threadId: string; decisionId: string; payload: Record<string, unknown> }): typeof reviewThreadMessages.$inferSelect | undefined;
  /** Non-authoritative human attention notice for a pending policy/agent
   * approval. Directs the full human reviewer thread to open_approval_center
   * without granting any approval authority to automated connectors. */
  queueHumanApprovalNotice(input: {
    threadId: string;
    approvalId: string;
    workspaceSessionId: string;
    workSessionId?: string;
    title: string;
    createdAt: string;
  }): typeof reviewThreadMessages.$inferSelect | undefined;
}

export function createReviewThreadStore(database: DatabaseHandle, options: { installationId?: string } = {}): ReviewThreadStore {
  const getForRoute = (routeId: string, routeEpoch: number) => {
    const row = database.db.select().from(reviewThreads).where(and(
      eq(reviewThreads.routeId, routeId), eq(reviewThreads.routeEpoch, routeEpoch),
    )).get();
    return row ? asThread(row) : undefined;
  };
  const getById = (threadId: string) => {
    const row = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, threadId)).get();
    return row ? asThread(row) : undefined;
  };
  return {
    getForRoute,
    getById,
    getActivationTarget(input) {
      const hash = createHash("sha256").update(input.activationSecret).digest("hex");
      const now = new Date().toISOString();
      const grant = database.db.select().from(reviewThreadActivations).where(and(
        eq(reviewThreadActivations.activationSecretSha256, hash),
        eq(reviewThreadActivations.principalId, input.principalId),
        isNull(reviewThreadActivations.consumedAt), isNull(reviewThreadActivations.revokedAt),
        gt(reviewThreadActivations.expiresAt, now),
      )).get();
      if (!grant) return undefined;
      const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, grant.routeId)).get();
      const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, grant.threadId)).get();
      if (!route || !thread || route.status !== "active" || route.routeEpoch !== grant.routeEpoch
        || thread.routeEpoch !== grant.routeEpoch || thread.status === "closed") return undefined;
      return asThread(thread);
    },
    getForContext(principalId, contextId) {
      const row = database.db.select().from(reviewThreads).where(and(
        eq(reviewThreads.reviewerPrincipalId, principalId),
        eq(reviewThreads.reviewerContextId, contextId),
        eq(reviewThreads.status, "active"),
      )).get();
      return row ? asThread(row) : undefined;
    },
    listForContext(principalId, contextId) {
      return database.db.select().from(reviewThreads).where(and(
        eq(reviewThreads.reviewerPrincipalId, principalId),
        eq(reviewThreads.reviewerContextId, contextId),
        eq(reviewThreads.status, "active"),
      )).all().map(asThread);
    },
    listMessages(threadId) {
      return database.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.threadId, threadId)).all();
    },
    queueAgentMessage(input) {
      const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, input.threadId)).get();
      if (!thread || thread.status !== "active") return undefined;
      const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
      if (!route || route.status !== "active" || route.routeEpoch !== thread.routeEpoch
        || route.deliveryTransport !== "native_cdp" || route.browserProfileId !== thread.browserProfileId) return undefined;
      // Pinned loops require an exact pre-bound conversation; isolated_review
      // gets its own fresh conversation tab at dispatch time.
      if (route.mode === "pinned_conversation" && thread.conversationBindingStatus !== "bound") return undefined;
      const existing = database.db.select().from(reviewThreadMessages).where(and(
        eq(reviewThreadMessages.threadId, thread.id), eq(reviewThreadMessages.submissionId, input.agentMessageId), eq(reviewThreadMessages.reviewEpoch, 0),
      )).get();
      if (existing) return existing;
      const now = new Date().toISOString();
      const id = `rmsg_${randomUUID()}`;
      const payload = {
        version: 1,
        messageId: input.agentMessageId,
        kind: input.kind,
        title: input.title?.slice(0, 300),
        body: input.body?.slice(0, 8_000),
        truncated: (input.title?.length ?? 0) > 300 || (input.body?.length ?? 0) > 8_000,
      };
      const payloadJson = JSON.stringify(payload);
      database.db.insert(reviewThreadMessages).values({
        id, threadId: thread.id, routeEpoch: thread.routeEpoch, workSessionId: thread.workSessionId,
        handoffId: input.agentMessageId, submissionId: input.agentMessageId, reviewEpoch: 0,
        roundNumber: 0, kind: "agent_message",
        payloadJson,
        payloadSha256: createHash("sha256").update(payloadJson).digest("hex"),
        status: "queued", revision: 1, createdAt: now, updatedAt: now,
      }).run();
      return database.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.id, id)).get();
    },
    queueSupervisorDecision(input) {
      const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, input.threadId)).get();
      if (!thread || thread.status !== "active") return undefined;
      const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
      if (!route || route.status !== "active" || route.routeEpoch !== thread.routeEpoch
        || route.deliveryTransport !== "native_cdp" || route.browserProfileId !== thread.browserProfileId) return undefined;
      if (route.mode === "pinned_conversation" && thread.conversationBindingStatus !== "bound") return undefined;
      const existing = database.db.select().from(reviewThreadMessages).where(and(
        eq(reviewThreadMessages.threadId, thread.id), eq(reviewThreadMessages.submissionId, input.decisionId), eq(reviewThreadMessages.reviewEpoch, 0),
      )).get();
      if (existing) return existing;
      const now = new Date().toISOString();
      const id = `rmsg_${randomUUID()}`;
      const payloadJson = JSON.stringify({ version: 1, ...input.payload });
      database.db.insert(reviewThreadMessages).values({
        id, threadId: thread.id, routeEpoch: thread.routeEpoch, workSessionId: thread.workSessionId,
        handoffId: input.decisionId, submissionId: input.decisionId, reviewEpoch: 0,
        roundNumber: 0, kind: "supervisor_decision",
        payloadJson,
        payloadSha256: createHash("sha256").update(payloadJson).digest("hex"),
        status: "queued", revision: 1, createdAt: now, updatedAt: now,
      }).run();
      return database.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.id, id)).get();
    },
    queueHumanApprovalNotice(input) {
      const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, input.threadId)).get();
      if (!thread || thread.status !== "active") return undefined;
      const existing = database.db.select().from(reviewThreadMessages).where(and(
        eq(reviewThreadMessages.threadId, thread.id),
        eq(reviewThreadMessages.submissionId, input.approvalId),
        eq(reviewThreadMessages.kind, "human_approval_notice"),
      )).get();
      if (existing) return existing;
      const now = new Date().toISOString();
      const id = `rmsg_${randomUUID()}`;
      // Non-authoritative attention packet ONLY: carries no approval token,
      // no options, and no decision capability. Directs the human/full
      // connector to invoke `open_approval_center`.
      const payload = {
        version: 1,
        kind: "human_approval_notice",
        approvalId: input.approvalId,
        workspaceSessionId: input.workspaceSessionId,
        ...(input.workSessionId ? { workSessionId: input.workSessionId } : {}),
        title: input.title.slice(0, 300),
        createdAt: input.createdAt,
        recommendedTool: "open_approval_center",
        message: `Human approval required for workspace ${input.workspaceSessionId}: ${input.title.slice(0, 200)}. Open the Kontrol approval center for approval ${input.approvalId}.`,
      };
      const payloadJson = JSON.stringify(payload);
      database.db.insert(reviewThreadMessages).values({
        id,
        threadId: thread.id,
        routeEpoch: thread.routeEpoch,
        workSessionId: input.workSessionId ?? thread.workSessionId,
        handoffId: input.approvalId,
        submissionId: input.approvalId,
        reviewEpoch: 0,
        roundNumber: 0,
        kind: "human_approval_notice",
        payloadJson,
        payloadSha256: createHash("sha256").update(payloadJson).digest("hex"),
        status: "queued",
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }).run();
      return database.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.id, id)).get();
    },
    createActivation(input) {
      const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, input.routeId)).get();
      if (!route || route.ownerPrincipalId !== input.ownerPrincipalId || route.status !== "active") throw new Error("Review route owner authorization failed.");
      const now = new Date();
      const expiresAt = new Date(now.getTime() + Math.max(60_000, Math.min(input.ttlMs ?? 30 * 60_000, 24 * 60 * 60_000))).toISOString();
      const raw = randomBytes(32).toString("base64url");
      const secret = `rta_${raw}`;
      const hash = createHash("sha256").update(secret).digest("hex");
      const thread = database.sqlite.transaction(() => {
        let current = getForRoute(route.id, route.routeEpoch);
        if (!current) {
          const id = `rthread_${randomUUID()}`;
          database.db.insert(reviewThreads).values({
            id, routeId: route.id, routeEpoch: route.routeEpoch, workSessionId: route.workSessionId,
            ownerPrincipalId: route.ownerPrincipalId, installationId: options.installationId ?? route.installationId ?? null,
            hostKind: "kontrol_ui", status: "pending_activation",
            maxRounds: route.maxReviewRounds, revision: 1, createdAt: now.toISOString(),
          }).run();
          current = getForRoute(route.id, route.routeEpoch);
        }
        if (!current || current.status === "closed") throw new Error("Review thread is closed.");
        database.db.insert(reviewThreadActivations).values({
          id: `rta_${randomUUID()}`, threadId: current.id, routeId: route.id, routeEpoch: route.routeEpoch,
          principalId: input.reviewerPrincipalId, activationSecretSha256: hash,
          createdAt: now.toISOString(), expiresAt,
        }).run();
        return current;
      })();
      return { threadId: thread.id, activationSecret: secret, expiresAt };
    },
    activate(input) {
      if (!input.contextId.trim()) throw new Error("Authenticated reviewer context is required.");
      const hash = createHash("sha256").update(input.activationSecret).digest("hex");
      const now = new Date().toISOString();
      return database.sqlite.transaction(() => {
        const grant = database.db.select().from(reviewThreadActivations).where(and(
          eq(reviewThreadActivations.activationSecretSha256, hash),
          eq(reviewThreadActivations.principalId, input.principalId),
          isNull(reviewThreadActivations.consumedAt), isNull(reviewThreadActivations.revokedAt),
          gt(reviewThreadActivations.expiresAt, now),
        )).get();
        if (!grant) throw new Error("Review thread activation is invalid, expired, or already consumed.");
        const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, grant.routeId)).get();
        const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, grant.threadId)).get();
        if (!route || !thread || route.status !== "active" || route.routeEpoch !== grant.routeEpoch
          || thread.routeEpoch !== grant.routeEpoch || thread.status === "closed") {
          throw new Error("Review thread activation is stale for the current route.");
        }
        // Installation binding: never activate a thread created by a
        // different installation into this instance.
        if (options.installationId && thread.installationId && thread.installationId !== options.installationId) {
          throw new Error("Review thread belongs to a different installation; this instance cannot activate it.");
        }
        const existingContextBinding = database.db.select().from(reviewThreads).where(and(
          eq(reviewThreads.reviewerPrincipalId, input.principalId),
          eq(reviewThreads.reviewerContextId, input.contextId),
          eq(reviewThreads.status, "active"),
        )).all().find((bound) => bound.id !== thread.id);
        if (existingContextBinding) throw new Error("This authenticated context is already bound to another active review thread.");
        const rebindsThread = Boolean(thread.reviewerContextId
          && (thread.reviewerContextId !== input.contextId || thread.reviewerPrincipalId !== input.principalId));
        if (input.reattachOnly && (!thread.reviewerContextId || !thread.reviewerPrincipalId || !rebindsThread)) {
          throw new Error("Review thread reattachment requires an existing binding and a distinct authenticated context.");
        }
        const consumed = database.db.update(reviewThreadActivations).set({ consumedAt: now }).where(and(
          eq(reviewThreadActivations.id, grant.id), isNull(reviewThreadActivations.consumedAt), isNull(reviewThreadActivations.revokedAt),
        )).run();
        if (consumed.changes !== 1) throw new Error("Review thread activation was consumed concurrently.");
        database.db.update(reviewThreadActivations).set({ revokedAt: now }).where(and(
          eq(reviewThreadActivations.threadId, thread.id), isNull(reviewThreadActivations.consumedAt), isNull(reviewThreadActivations.revokedAt),
        )).run();
        if (rebindsThread) {
          const releasedStatus = route.mode === "pinned_conversation" ? "ready" : "awaiting_attachment";
          database.db.update(reviewHandoffs).set({
            status: releasedStatus,
            claimedByPrincipalId: null,
            claimedByOwnerContextId: null,
            claimedAt: null,
            claimExpiresAt: null,
            revision: sql`${reviewHandoffs.revision} + 1`,
          }).where(and(eq(reviewHandoffs.routeId, route.id), eq(reviewHandoffs.routeEpoch, route.routeEpoch), eq(reviewHandoffs.status, "claimed"))).run();
          // A replacement reviewer context must receive any still-pending
          // packet again. Keep `presenting` fenced because the old host may
          // already have accepted it; explicit recovery can acknowledge the
          // possible duplicate before requeueing that uncertain state.
          database.db.update(reviewThreadMessages).set({ status: "queued", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: now })
            .where(and(
              eq(reviewThreadMessages.threadId, thread.id),
              inArray(reviewThreadMessages.status, ["presented", "reviewer_claimed", "failed"]),
            )).run();
        }
        database.db.update(reviewThreads).set({
          reviewerPrincipalId: input.principalId,
          reviewerContextId: input.contextId,
          hostKind: input.hostKind ?? "kontrol_ui",
          hostConversationId: input.hostConversationId ?? null,
          hostBindingVerified: false,
          status: "active",
          activatedAt: thread.activatedAt ?? now,
          revision: thread.revision + 1,
        }).where(and(eq(reviewThreads.id, thread.id), eq(reviewThreads.revision, thread.revision))).run();
        database.db.update(reviewThreadMessages).set({ status: "queued", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: now })
          .where(and(eq(reviewThreadMessages.threadId, thread.id), eq(reviewThreadMessages.status, "awaiting_activation"))).run();
        return getById(thread.id)!;
      })();
    },
    ensureAutomatedTransportBinding(input) {
      // P0.27: Enforce exact automated reviewer principal.
      if (input.reviewerPrincipalId !== "webui-reviewer") {
        throw new Error(`Automated transport binding requires reviewerPrincipalId === "webui-reviewer" (got "${input.reviewerPrincipalId}").`);
      }
      const now = new Date().toISOString();
      const contextStore = new ReviewerContextStore(database);
      return database.sqlite.transaction(() => {
        const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, input.routeId)).get();
        const expectedEpoch = input.routeEpoch ?? route?.routeEpoch;
        if (!route || route.status !== "active" || route.routeEpoch !== expectedEpoch || route.deliveryTransport !== "native_cdp") {
          throw new Error("Automated transport binding requires an active native_cdp review route for the exact epoch.");
        }
        if (input.browserProfileId !== route.browserProfileId) {
          throw new Error(`Automated transport binding browserProfileId "${input.browserProfileId}" does not match route browserProfileId "${route.browserProfileId ?? "none"}".`);
        }
        let current = getForRoute(route.id, route.routeEpoch);
        if (!current) {
          const id = `rthread_${randomUUID()}`;
          database.db.insert(reviewThreads).values({
            id, routeId: route.id, routeEpoch: route.routeEpoch, workSessionId: route.workSessionId,
            ownerPrincipalId: route.ownerPrincipalId, installationId: input.installationId ?? options.installationId ?? route.installationId ?? null,
            hostKind: "chatgpt_browser", status: "pending_activation",
            maxRounds: route.maxReviewRounds, revision: 1, createdAt: now,
          }).run();
          current = getForRoute(route.id, route.routeEpoch)!;
        }
        if (current.status === "closed") {
          throw new Error(`Review thread ${current.id} is closed and cannot accept automated transport binding.`);
        }
        if (
          current.status === "active"
          && current.reviewerPrincipalId === "webui-reviewer"
          && current.browserProfileId === input.browserProfileId
          && Boolean(current.reviewerContextId)
        ) {
          return current;
        }
        // P0.27: Revoke any prior review_thread-scoped capabilities for this thread before issuing a replacement.
        database.sqlite.prepare(`
          update reviewer_contexts
          set revoked_at = ?
          where scope_kind = 'review_thread'
            and scope_ref = ?
            and revoked_at is null
        `).run(now, current.id);
        // Issue a real server-backed ReviewerContextStore record for this route generation.
        const issued = contextStore.issueContext({
          principalId: "webui-reviewer",
          scopeKind: "review_thread",
          scopeRef: current.id,
          routeEpoch: route.routeEpoch,
        });
        database.db.update(reviewThreads).set({
          reviewerPrincipalId: "webui-reviewer",
          reviewerContextId: issued.record.ownerContextId,
          hostKind: "chatgpt_browser",
          browserProfileId: input.browserProfileId,
          status: "active",
          activatedAt: current.activatedAt ?? now,
          revision: current.revision + 1,
        }).where(and(eq(reviewThreads.id, current.id), eq(reviewThreads.revision, current.revision))).run();
        database.db.update(reviewThreadMessages).set({ status: "queued", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: now })
          .where(and(eq(reviewThreadMessages.threadId, current.id), eq(reviewThreadMessages.status, "awaiting_activation"))).run();
        return getById(current.id)!;
      })();
    },
    ensureInteractiveReviewThread(input) {
      if (!input.reviewerPrincipalId.trim() || !input.reviewerContextId.trim()) {
        throw new Error("Interactive review thread binding requires an authenticated reviewer principal and context.");
      }
      const now = new Date().toISOString();
      return database.sqlite.transaction(() => {
        const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, input.routeId)).get();
        const expectedEpoch = input.routeEpoch ?? route?.routeEpoch;
        if (!route || route.status !== "active" || route.routeEpoch !== expectedEpoch) {
          throw new Error("Interactive review thread binding requires an active review route for the exact epoch.");
        }
        if (route.deliveryTransport !== "mcp_app" && route.deliveryTransport !== "manual") {
          throw new Error(`Interactive review thread binding does not apply to deliveryTransport="${route.deliveryTransport}".`);
        }
        let current = getForRoute(route.id, route.routeEpoch);
        if (!current) {
          const id = `rthread_${randomUUID()}`;
          database.db.insert(reviewThreads).values({
            id,
            routeId: route.id,
            routeEpoch: route.routeEpoch,
            workSessionId: route.workSessionId,
            ownerPrincipalId: route.ownerPrincipalId,
            installationId: input.installationId ?? options.installationId ?? route.installationId ?? null,
            reviewerPrincipalId: input.reviewerPrincipalId,
            reviewerContextId: input.reviewerContextId,
            hostKind: input.hostKind ?? "mcp_app",
            hostBindingVerified: false,
            status: "active",
            maxRounds: route.maxReviewRounds,
            revision: 1,
            createdAt: now,
            activatedAt: now,
          }).run();
          return getForRoute(route.id, route.routeEpoch)!;
        }
        if (current.status === "closed") {
          throw new Error(`Review thread ${current.id} is closed and cannot accept interactive binding.`);
        }
        if (
          current.status === "active"
          && current.reviewerPrincipalId === input.reviewerPrincipalId
          && current.reviewerContextId === input.reviewerContextId
        ) {
          return current;
        }
        database.db.update(reviewThreads).set({
          reviewerPrincipalId: input.reviewerPrincipalId,
          reviewerContextId: input.reviewerContextId,
          hostKind: input.hostKind ?? "mcp_app",
          status: "active",
          activatedAt: current.activatedAt ?? now,
          revision: current.revision + 1,
        }).where(and(eq(reviewThreads.id, current.id), eq(reviewThreads.revision, current.revision))).run();
        database.db.update(reviewThreadMessages).set({ status: "queued", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: now })
          .where(and(eq(reviewThreadMessages.threadId, current.id), eq(reviewThreadMessages.status, "awaiting_activation"))).run();
        return getById(current.id)!;
      })();
    },
    setRouteStatus(routeId, routeEpoch, status) {
      const current = database.db.select().from(reviewThreads).where(and(eq(reviewThreads.routeId, routeId), eq(reviewThreads.routeEpoch, routeEpoch))).get();
      if (!current || current.status === "closed") return;
      // A route-status change must not fabricate an active thread binding when
      // none exists. preserve `pending_activation` until a real reviewer
      // context has been bound, otherwise a resume would look ready while the
      // thread has no principal/context to deliver into.
      const activated = Boolean(current.reviewerPrincipalId && current.reviewerContextId);
      const nextThreadStatus = status === "closed" || status === "disabled"
        ? "closed"
        : status === "paused"
          ? activated ? "paused" : "pending_activation"
          : activated ? "active" : "pending_activation";
      database.sqlite.transaction(() => {
        database.db.update(reviewThreads).set({
          status: nextThreadStatus,
          closedAt: nextThreadStatus === "closed" ? new Date().toISOString() : null,
          revision: sql`${reviewThreads.revision} + 1`,
        }).where(and(eq(reviewThreads.id, current.id), eq(reviewThreads.revision, current.revision))).run();
        if (nextThreadStatus !== "active") {
          database.db.update(reviewThreadMessages).set({ status: "awaiting_activation", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: new Date().toISOString() })
            .where(and(eq(reviewThreadMessages.threadId, current.id), eq(reviewThreadMessages.status, "queued"))).run();
        } else {
          database.db.update(reviewThreadMessages).set({ status: "queued", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: new Date().toISOString() })
            .where(and(eq(reviewThreadMessages.threadId, current.id), eq(reviewThreadMessages.status, "awaiting_activation"))).run();
        }
        if (nextThreadStatus === "closed") {
          database.db.update(reviewThreadActivations).set({ revokedAt: new Date().toISOString() }).where(and(eq(reviewThreadActivations.threadId, current.id), isNull(reviewThreadActivations.consumedAt), isNull(reviewThreadActivations.revokedAt))).run();
        }
      })();
    },
    closeForSession(workSessionId) {
      const now = new Date().toISOString();
      database.sqlite.prepare("update review_threads set status = 'closed', closed_at = ?, revision = revision + 1 where work_session_id = ? and status != 'closed'").run(now, workSessionId);
      database.sqlite.prepare("update review_thread_activations set revoked_at = ? where thread_id in (select id from review_threads where work_session_id = ?) and consumed_at is null and revoked_at is null").run(now, workSessionId);
    },
  };
}
