/**
 * Review-thread activation, reattachment, message listing, and delivery tools.
 */
import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod/v4";
import type { BridgeConfig } from "../context.js";
import { registerMutationAppTool } from "../app-tool.js";
import { forbidden, isReviewer, reviewerThreadContextId, requireWorkSessionMutation } from "../shared.js";
import { authorizeParticipantReviewTool } from "../review-participant-guard.js";
import { authorizeParticipantOperation } from "../../participants/authorization-service.js";
import { reviewBrowserTurnResolutions, reviewBrowserTurns, reviewThreadMessages } from "../../db/schema.js";
import { ReviewerContextStore } from "../../mcp/context-authority.js";
import { workspaceAppRenderToolMeta } from "../../workspace-app-resource.js";

export function registerThreadTools(server: McpServer, config: BridgeConfig): void {
  const routes = config.reviewRoutes;

  registerAppTool(
    server,
    "list_review_thread_messages",
    {
      title: "List review thread messages",
      description: "Read the bounded delivery index for the reviewer thread activated in this authenticated context. Reading does not mark packets delivered.",
      inputSchema: { threadId: z.string() },
      outputSchema: { threadId: z.string(), routeEpoch: z.number(), messages: z.array(z.object({ handoffId: z.string(), submissionId: z.string(), reviewEpoch: z.number(), roundNumber: z.number(), kind: z.string(), status: z.string(), deliveryState: z.string(), nextAction: z.string(), revision: z.number(), payloadSha256: z.string() })) },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ threadId }: { threadId: string }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "list_review_thread_messages");
      const thread = config.reviewThreads?.getById(threadId);
      if (!thread || thread.status !== "active" || thread.reviewerPrincipalId !== (config.principalId ?? `role:${config.principalRole ?? "reviewer"}`)
        || thread.reviewerContextId !== reviewerThreadContextId(config)) {
        return { content: [{ type: "text" as const, text: "Review thread access denied." }], isError: true };
      }
      const route = routes?.getRouteBySession(thread.workSessionId);
      if (!route || route.routeEpoch !== thread.routeEpoch || route.status === "disabled" || route.status === "closed") {
        return { content: [{ type: "text" as const, text: "Review thread is unavailable for the current route epoch." }], isError: true };
      }
      const recentMessages = config.reviewThreads!.listMessages(threadId).slice(-20);
      const attempts = new Map(recentMessages.map((message) => [message.id, config.db?.db.select().from(reviewBrowserTurns)
        .where(eq(reviewBrowserTurns.reviewMessageId, message.id)).orderBy(desc(reviewBrowserTurns.attemptNumber)).limit(1).get()]));
      const terminalReasonByAttempt = new Map<string, string>();
      for (const attempt of attempts.values()) {
        if (!attempt || attempt.state !== "failed") continue;
        const receipt = config.db?.db.select().from(reviewBrowserTurnResolutions)
          .where(eq(reviewBrowserTurnResolutions.attemptId, attempt.id)).get();
        if (receipt?.resolution === "reviewer_unrecoverable") {
          terminalReasonByAttempt.set(attempt.id, receipt.reasonCode ?? "unspecified");
        }
      }
      const messages = recentMessages.map((message) => {
        const attempt = attempts.get(message.id);
        const terminalReason = attempt ? terminalReasonByAttempt.get(attempt.id) : undefined;
        const deliveryState = attempt?.state === "uncertain" ? "dispatch_uncertain"
          : attempt?.state === "awaiting_feedback" ? "awaiting_reviewer_action"
            : attempt?.state === "prompt_accepted" || attempt?.state === "model_generating" || attempt?.state === "generation_finished" ? "prompt_accepted"
              : terminalReason !== undefined ? "reviewer_unrecoverable"
                : ["blocked_auth", "blocked_browser", "failed"].includes(attempt?.state ?? "") || message.status === "failed" ? "recovery_required"
                  : ["feedback_committed", "settled"].includes(attempt?.state ?? "") ? "feedback_committed"
                    : message.status === "presented" ? "prompt_accepted"
                      : message.status === "queued" ? "pending_delivery"
                        : message.status === "settled" ? "feedback_committed"
                          : "delivery_pending";
        const nextAction = deliveryState === "pending_delivery" ? "Deliver the queued packet through the active reviewer context."
          : deliveryState === "dispatch_uncertain" ? "Inspect the exact conversation and resolve this attempt before any resend."
            : deliveryState === "prompt_accepted" ? "Wait for generation or inspect the exact conversation; generation is not a verdict."
              : deliveryState === "awaiting_reviewer_action" ? "Submit feedback through the authenticated review tools."
                : deliveryState === "feedback_committed" ? "No reviewer action is pending for this message."
                  : deliveryState === "reviewer_unrecoverable" ? `The reviewer declared this attempt terminally unrecoverable (${terminalReason}). Await operator decision; do not resend. Preserved partial text is unverified diagnostic context, not a verdict.`
                    : deliveryState === "recovery_required" ? "Check browser login, profile ownership, and connection, then resolve the durable attempt."
                      : "Check the active reviewer transport and delivery receipt.";
        return {
          handoffId: message.handoffId, submissionId: message.submissionId,
          reviewEpoch: message.reviewEpoch, roundNumber: message.roundNumber, kind: message.kind,
          status: message.status, deliveryState, nextAction, revision: message.revision,
          payloadSha256: message.payloadSha256,
        };
      });
      return { content: [{ type: "text" as const, text: `Review thread ${threadId} has ${messages.length} recent submission packet(s).` }], structuredContent: { threadId, routeEpoch: thread.routeEpoch, messages } };
    },
  );

  registerMutationAppTool(
    server,
    "requeue_review_thread_delivery",
    {
      title: "Requeue an uncertain review message",
      description: "Explicitly retry a failed or uncertain delivery for the active reviewer thread. An uncertain `presenting` message requires acknowledging that the host may already have received it; handoff identity and feedback commit remain idempotently fenced.",
      inputSchema: { handoffId: z.string(), threadId: z.string(), expectedRevision: z.number().int().min(1), acceptPossibleDuplicate: z.boolean().default(false) },
      outputSchema: { handoffId: z.string(), status: z.string(), revision: z.number() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ handoffId, threadId, expectedRevision, acceptPossibleDuplicate }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "requeue_review_thread_delivery");
      if (!config.db || !config.reviewThreads) return { content: [{ type: "text" as const, text: "Review thread storage is unavailable." }], isError: true };
      const thread = config.reviewThreads.getById(threadId);
      const boundCap = config.connectionContext?.reviewerContextId
        ? new ReviewerContextStore(config.db).getContext(config.connectionContext.reviewerContextId)
        : undefined;
      if (!thread || thread.status !== "active" || thread.reviewerPrincipalId !== (config.principalId ?? `role:${config.principalRole ?? "reviewer"}`)
        || thread.reviewerContextId !== reviewerThreadContextId(config)
        || (boundCap?.scopeRef && boundCap.scopeRef !== thread.id)
        || (boundCap?.routeEpoch !== undefined && boundCap.routeEpoch !== thread.routeEpoch)) return { content: [{ type: "text" as const, text: "Review thread access denied." }], isError: true };
      const message = thread && config.db.db.select().from(reviewThreadMessages).where(and(
        eq(reviewThreadMessages.threadId, thread.id), eq(reviewThreadMessages.handoffId, handoffId),
      )).get();
      if (!thread || !message) return { content: [{ type: "text" as const, text: "Review message is not bound to the active reviewer context." }], isError: true };
      const route = routes?.getRouteBySession(thread.workSessionId);
      if (!route || route.status !== "active" || route.routeEpoch !== thread.routeEpoch || message.routeEpoch !== thread.routeEpoch) {
        return { content: [{ type: "text" as const, text: "Review message belongs to an inactive route generation." }], isError: true };
      }
      if (message.status !== "presenting" && message.status !== "failed") {
        return { content: [{ type: "text" as const, text: `Review message status ${message.status} cannot be requeued.` }], isError: true };
      }
      if (message.status === "presenting" && !acceptPossibleDuplicate) {
        return { content: [{ type: "text" as const, text: "The previous host response is uncertain. Set acceptPossibleDuplicate=true only after reviewing the delivery status." }], isError: true };
      }
      if (createHash("sha256").update(message.payloadJson).digest("hex") !== message.payloadSha256) {
        return { content: [{ type: "text" as const, text: "Review packet integrity check failed." }], isError: true };
      }
      const updatedAt = new Date().toISOString();
      const updated = config.db.db.update(reviewThreadMessages).set({ status: "queued", revision: message.revision + 1, updatedAt })
        .where(and(eq(reviewThreadMessages.id, message.id), eq(reviewThreadMessages.revision, expectedRevision), eq(reviewThreadMessages.status, message.status))).run();
      if (updated.changes !== 1) return { content: [{ type: "text" as const, text: "Review delivery revision conflict." }], isError: true };
      config.eventStore.appendEvent({ type: "review.thread.delivery_requeued", sessionId: thread.workSessionId, payload: { threadId: thread.id, handoffId } });
      return { content: [{ type: "text" as const, text: `Review message ${handoffId} requeued for host delivery.` }], structuredContent: { handoffId, status: "queued", revision: message.revision + 1 } };
    },
  );

  registerAppTool(
    server,
    "prepare_review_thread_activation",
    {
      title: "Prepare reviewer thread activation",
      description: "Create a one-time, expiring grant for an explicitly opened reviewer context or an owner-authorized replacement context. Use reattach_review_thread to recover an existing thread after a connection change; Kontrol cannot silently create a ChatGPT conversation.",
      inputSchema: { workSessionId: z.string(), reviewerPrincipalId: z.string().min(1), ttlMs: z.number().int().min(60_000).max(86_400_000).optional() },
      outputSchema: { threadId: z.string(), activationSecret: z.string(), expiresAt: z.string() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ workSessionId, reviewerPrincipalId, ttlMs }: { workSessionId: string; reviewerPrincipalId: string; ttlMs?: number }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "prepare_review_thread_activation");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      if (!config.reviewThreads || !routes) return { content: [{ type: "text" as const, text: "Review thread storage is unavailable." }], isError: true };
      try {
        const route = routes.getRouteBySession(workSessionId);
        if (!route || route.status !== "active") throw new Error("An active review route is required.");
        const grant = config.reviewThreads.createActivation({ routeId: route.id, ownerPrincipalId: config.principalId ?? `role:${config.principalRole ?? "reviewer"}`, reviewerPrincipalId, ttlMs });
        return { content: [{ type: "text" as const, text: `Activation grant prepared for reviewer ${reviewerPrincipalId}; use it once in the fresh reviewer context before ${grant.expiresAt}.` }], structuredContent: grant };
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  );

  registerAppTool(
    server,
    "activate_review_thread",
    {
      title: "Activate reviewer thread",
      description: "Consume a one-time owner-issued grant and bind this authenticated reviewer context to the persistent Kontrol review thread.",
      inputSchema: { activationSecret: z.string().min(20), hostKind: z.enum(["chatgpt", "kontrol_ui", "external"]).optional(), hostConversationId: z.string().optional() },
      outputSchema: { tool: z.literal("activate_review_thread"), threadId: z.string(), reviewThreadId: z.string(), routeId: z.string(), routeEpoch: z.number(), workspaceId: z.string(), status: z.string(), hostBindingVerified: z.boolean(), reviewThreadContextToken: z.string().optional() },
      _meta: workspaceAppRenderToolMeta(),
      annotations: { readOnlyHint: false },
    },
    async ({ activationSecret, hostKind, hostConversationId }: { activationSecret: string; hostKind?: "chatgpt" | "kontrol_ui" | "external"; hostConversationId?: string }) => {
      if (config.connectionContext?.participantAuthError) {
        return {
          content: [{ type: "text" as const, text: `Forbidden: participant transport authentication failed (${config.connectionContext.participantAuthError}).` }],
          isError: true,
        };
      }
      const isParticipantCaller = Boolean(config.connectionContext?.authenticatedParticipant && config.db);
      if (isParticipantCaller) {
        const preAuth = authorizeParticipantOperation({
          db: config.db!,
          workspaces: config.workspaces,
          connectionContext: config.connectionContext,
          operation: "invoke_tool",
          toolName: "activate_review_thread",
        });
        if (!preAuth.allowed) {
          return { content: [{ type: "text" as const, text: preAuth.reason }], isError: true };
        }
      } else if (!isReviewer(config.principalRole)) {
        return forbidden(config.principalRole, "activate_review_thread");
      }
      if (!config.reviewThreads) return { content: [{ type: "text" as const, text: "Review thread storage is unavailable." }], isError: true };
      if (config.connectionContext?.reviewerContextDenialReason) {
        return { content: [{ type: "text" as const, text: `Review thread context denied: ${config.connectionContext.reviewerContextDenialReason}.` }], isError: true };
      }
      let contextId = reviewerThreadContextId(config);
      let issuedToken: string | undefined;
      try {
        const principalId = config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
        const target = config.reviewThreads.getActivationTarget({ activationSecret, principalId });
        if (!target) throw new Error("Review thread activation is invalid, expired, or already consumed.");
        if (isParticipantCaller) {
          const participantAuth = authorizeParticipantReviewTool(config, target.workSessionId, "activate_review_thread");
          if (!participantAuth.ok) {
            return { content: [{ type: "text" as const, text: participantAuth.message }], isError: true };
          }
        }
        if (!contextId) {
          if (!config.db || !config.connectionContext?.authenticatedPrincipalId) {
            return { content: [{ type: "text" as const, text: "A server-issued authenticated MCP reviewer session or principal is required to activate this thread." }], isError: true };
          }
          const issued = new ReviewerContextStore(config.db).issueContext({
            principalId: config.connectionContext.authenticatedPrincipalId,
            scopeKind: "review_thread",
            scopeRef: target.id,
            routeEpoch: target.routeEpoch,
          });
          contextId = issued.record.ownerContextId;
          issuedToken = issued.token;
        }
        const workspaceId = config.workSessions.get(target.workSessionId)?.workspaceSessionId;
        if (!workspaceId) throw new Error("The review thread workspace could not be resolved.");
        const thread = config.reviewThreads.activate({
          activationSecret,
          principalId,
          contextId,
          hostKind,
          hostConversationId,
        });
        config.eventStore.appendEvent({ type: "review.thread.activated", sessionId: thread.workSessionId, workspaceSessionId: workspaceId, payload: { threadId: thread.id, routeId: thread.routeId, routeEpoch: thread.routeEpoch, reviewerPrincipalId: thread.reviewerPrincipalId, hostBindingVerified: false } });
        return { content: [{ type: "text" as const, text: `Review thread ${thread.id} activated for route epoch ${thread.routeEpoch}. Host conversation identity remains unverified.` }], structuredContent: { tool: "activate_review_thread", threadId: thread.id, reviewThreadId: thread.id, routeId: thread.routeId, routeEpoch: thread.routeEpoch, workspaceId, status: thread.status, hostBindingVerified: thread.hostBindingVerified, ...(issuedToken ? { reviewThreadContextToken: issuedToken } : {}) } };
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  );

  registerAppTool(
    server,
    "reattach_review_thread",
    {
      title: "Reattach reviewer thread",
      description: "Consume an owner-issued, one-time recovery grant to move the existing reviewer thread to this authenticated replacement context. The thread ID and round budget are preserved; uncertain presenting messages remain fenced for explicit recovery.",
      inputSchema: { activationSecret: z.string().min(20), hostKind: z.enum(["chatgpt", "kontrol_ui", "external"]).optional(), hostConversationId: z.string().optional() },
      outputSchema: { tool: z.literal("reattach_review_thread"), threadId: z.string(), reviewThreadId: z.string(), routeId: z.string(), routeEpoch: z.number(), workspaceId: z.string(), status: z.string(), hostBindingVerified: z.boolean(), reviewThreadContextToken: z.string().optional() },
      _meta: workspaceAppRenderToolMeta(),
      annotations: { readOnlyHint: false },
    },
    async ({ activationSecret, hostKind, hostConversationId }: { activationSecret: string; hostKind?: "chatgpt" | "kontrol_ui" | "external"; hostConversationId?: string }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "reattach_review_thread");
      if (!config.reviewThreads) return { content: [{ type: "text" as const, text: "Review thread storage is unavailable." }], isError: true };
      if (config.connectionContext?.reviewerContextDenialReason) {
        return { content: [{ type: "text" as const, text: `Review thread context denied: ${config.connectionContext.reviewerContextDenialReason}.` }], isError: true };
      }
      let contextId = reviewerThreadContextId(config);
      let issuedToken: string | undefined;
      try {
        const principalId = config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
        const target = config.reviewThreads.getActivationTarget({ activationSecret, principalId });
        if (!target) throw new Error("Review thread activation is invalid, expired, or already consumed.");
        if (!contextId) {
          if (!config.db || !config.connectionContext?.authenticatedPrincipalId) {
            return { content: [{ type: "text" as const, text: "A server-issued authenticated MCP reviewer session or principal is required to reattach this thread." }], isError: true };
          }
          const issued = new ReviewerContextStore(config.db).issueContext({
            principalId: config.connectionContext.authenticatedPrincipalId,
            scopeKind: "review_thread",
            scopeRef: target.id,
            routeEpoch: target.routeEpoch,
          });
          contextId = issued.record.ownerContextId;
          issuedToken = issued.token;
        }
        const workspaceId = config.workSessions.get(target.workSessionId)?.workspaceSessionId;
        if (!workspaceId) throw new Error("The review thread workspace could not be resolved.");
        const thread = config.reviewThreads.activate({
          activationSecret,
          principalId,
          contextId,
          hostKind,
          hostConversationId,
          reattachOnly: true,
        });
        config.eventStore.appendEvent({ type: "review.thread.reattached", sessionId: thread.workSessionId, workspaceSessionId: workspaceId, payload: { threadId: thread.id, routeId: thread.routeId, routeEpoch: thread.routeEpoch, reviewerPrincipalId: thread.reviewerPrincipalId, hostBindingVerified: false } });
        return { content: [{ type: "text" as const, text: `Review thread ${thread.id} reattached in route epoch ${thread.routeEpoch}.` }], structuredContent: { tool: "reattach_review_thread", threadId: thread.id, reviewThreadId: thread.id, routeId: thread.routeId, routeEpoch: thread.routeEpoch, workspaceId, status: thread.status, hostBindingVerified: thread.hostBindingVerified, ...(issuedToken ? { reviewThreadContextToken: issuedToken } : {}) } };
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  );

  registerAppTool(
    server,
    "claim_review_thread_deliveries",
    {
      title: "Claim queued review messages",
      description: "Claim queued packets for delivery into this explicitly activated WebUI conversation. Claims are durable so uncertain host responses are not blindly resent.",
      inputSchema: { routeId: z.string().optional(), routeEpoch: z.number().int().positive().optional() },
      outputSchema: { messages: z.array(z.object({ threadId: z.string(), handoffId: z.string(), handoffRevision: z.number(), payloadSha256: z.string(), packet: z.record(z.string(), z.unknown()) })) },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ routeId, routeEpoch }: { routeId?: string; routeEpoch?: number }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "claim_review_thread_deliveries");
      if (!config.db || !config.reviewThreads) return { content: [{ type: "text" as const, text: "Review thread storage is unavailable." }], isError: true };
      const contextId = reviewerThreadContextId(config);
      if (!contextId) return { content: [{ type: "text" as const, text: "A server-issued authenticated MCP reviewer session is required." }], isError: true };
      const boundCap = config.connectionContext?.reviewerContextId
        ? new ReviewerContextStore(config.db).getContext(config.connectionContext.reviewerContextId)
        : undefined;
      const threads = config.reviewThreads.listForContext(config.principalId ?? `role:${config.principalRole ?? "reviewer"}`, contextId)
        .filter((thread) =>
          (!routeId || thread.routeId === routeId)
          && (routeEpoch === undefined || thread.routeEpoch === routeEpoch)
          && (!boundCap?.scopeRef || boundCap.scopeRef === thread.id)
          && (boundCap?.routeEpoch === undefined || boundCap.routeEpoch === thread.routeEpoch),
        );
      const messages = config.db.sqlite.transaction(() => {
        const claimed: Array<{ threadId: string; handoffId: string; handoffRevision: number; payloadSha256: string; packet: Record<string, unknown> }> = [];
        for (const thread of threads) {
          const route = routes?.getRouteBySession(thread.workSessionId);
          if (!route || route.routeEpoch !== thread.routeEpoch || route.status !== "active") continue;
          const queued = config.db!.db.select().from(reviewThreadMessages).where(and(
            eq(reviewThreadMessages.threadId, thread.id), eq(reviewThreadMessages.status, "queued"),
          )).all();
          for (const row of queued) {
            if (createHash("sha256").update(row.payloadJson).digest("hex") !== row.payloadSha256) continue;
            let packet: Record<string, unknown>;
            try { packet = JSON.parse(row.payloadJson) as Record<string, unknown>; } catch { continue; }
            if (row.kind === "human_approval_notice") {
              const changed = config.db!.db.update(reviewThreadMessages).set({ status: "presenting", revision: row.revision + 1, updatedAt: new Date().toISOString() })
                .where(and(eq(reviewThreadMessages.id, row.id), eq(reviewThreadMessages.revision, row.revision), eq(reviewThreadMessages.status, "queued"))).run();
              if (changed.changes === 1) claimed.push({ threadId: thread.id, handoffId: row.handoffId, handoffRevision: 0, payloadSha256: row.payloadSha256, packet });
              continue;
            }
            const handoff = routes?.getHandoffById(row.handoffId);
            if (!handoff || handoff.routeEpoch !== thread.routeEpoch || handoff.status === "feedback_committed") continue;
            const changed = config.db!.db.update(reviewThreadMessages).set({ status: "presenting", revision: row.revision + 1, updatedAt: new Date().toISOString() })
              .where(and(eq(reviewThreadMessages.id, row.id), eq(reviewThreadMessages.revision, row.revision), eq(reviewThreadMessages.status, "queued"))).run();
            if (changed.changes === 1) claimed.push({ threadId: thread.id, handoffId: row.handoffId, handoffRevision: handoff.revision, payloadSha256: row.payloadSha256, packet });
          }
        }
        return claimed;
      })();
      return { content: [{ type: "text" as const, text: `Claimed ${messages.length} queued review message(s) for host delivery.` }], structuredContent: { messages } };
    },
  );

  registerAppTool(
    server,
    "acknowledge_review_thread_delivery",
    {
      title: "Record review message delivery",
      description: "Record the host's successful acceptance of a review message into the active conversation. This does not assert that the model read or reviewed it.",
      inputSchema: { threadId: z.string(), handoffId: z.string(), payloadSha256: z.string().length(64), outcome: z.enum(["accepted", "rejected"]) },
      outputSchema: { handoffId: z.string(), status: z.string() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    async ({ threadId, handoffId, payloadSha256, outcome }: { threadId: string; handoffId: string; payloadSha256: string; outcome: "accepted" | "rejected" }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "acknowledge_review_thread_delivery");
      if (!config.db || !config.reviewThreads) return { content: [{ type: "text" as const, text: "Review thread storage is unavailable." }], isError: true };
      const thread = config.reviewThreads.getById(threadId);
      const boundCap = config.connectionContext?.reviewerContextId
        ? new ReviewerContextStore(config.db).getContext(config.connectionContext.reviewerContextId)
        : undefined;
      if (!thread || thread.status !== "active" || thread.reviewerPrincipalId !== (config.principalId ?? `role:${config.principalRole ?? "reviewer"}`)
        || thread.reviewerContextId !== reviewerThreadContextId(config)
        || (boundCap?.scopeRef && boundCap.scopeRef !== thread.id)
        || (boundCap?.routeEpoch !== undefined && boundCap.routeEpoch !== thread.routeEpoch)) return { content: [{ type: "text" as const, text: "Review thread access denied." }], isError: true };
      const route = routes?.getRouteBySession(thread.workSessionId);
      if (!route || route.routeEpoch !== thread.routeEpoch || route.status !== "active") return { content: [{ type: "text" as const, text: "The active review thread route is unavailable." }], isError: true };
      const result = config.db.db.update(reviewThreadMessages).set({ status: outcome === "accepted" ? "presented" : "failed", revision: sql`${reviewThreadMessages.revision} + 1`, updatedAt: new Date().toISOString() })
        .where(and(eq(reviewThreadMessages.threadId, thread.id), eq(reviewThreadMessages.handoffId, handoffId), eq(reviewThreadMessages.payloadSha256, payloadSha256), eq(reviewThreadMessages.status, "presenting"))).run();
      if (result.changes !== 1) return { content: [{ type: "text" as const, text: "Delivery receipt did not match an active claimed packet." }], isError: true };
      return { content: [{ type: "text" as const, text: `Host delivery ${outcome}; reviewer action is still pending.` }], structuredContent: { handoffId, status: outcome === "accepted" ? "presented" : "failed" } };
    },
  );
}
