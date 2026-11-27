/**
 * Agent-to-WebUI message and artifact tools
 *
 * Extracted verbatim from the original acp-bridge.ts god module (P0 refactor):
 * this capability module owns one semantic slice of the reviewer/worker
 * control-plane API and receives the same typed BridgeConfig context.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "./context.js";
import { isAutomatedWebUiReviewer } from "./context.js";
import { commitCanonicalConsultationReply } from "../agent-messaging/reply-commit-service.js";
import { createReviewerInvocationBroker } from "../reviewer-invocation/broker.js";
import { ReviewerInvocationStore } from "../reviewer-invocation/invocation-store.js";
import { createInvocationProtocolPacketReader } from "../reviewer-invocation/protocol-packet-reader.js";
import { deriveContextPolicyFromRouteMode, deriveInvocationMode, isExternalReviewerTransport } from "../reviewer-invocation/types.js";
import {
  authorizeWebUiClientAgentMessageDelivery,
  authorizeWebUiTurn,
  resolveDeliverySettlementAuthority,
} from "../review-browser/turn-authority.js";
import {
  hashNormalizedSettlementRequest,
  recordDeliverySettlementCommit,
  sha256Hex,
} from "../review-browser/settlement-provenance.js";
import { AGENT_MESSAGE_KINDS } from "../agent-messages.js";
import { retryableMutationValidationResult } from "../mutation-receipts.js";
import { registerMutationAppTool } from "./app-tool.js";
import { forbidden, isReviewer, requireWorkerDeliveryBinding, requireWorkSessionMutation, requireWorkSessionRead, workspaceAppModelAndAppMeta } from "./shared.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";

const TERMINAL_REVIEWER_MESSAGE_STATUSES = new Set([
  "approved",
  "rejected",
  "cancelled",
  "failed",
  "failed_protocol",
]);

/**
 * Shared canonical authority for `post_reviewer_message` and
 * `kontrol.reviewer.note`. Always emits `title`, `body`, and `status` on
 * `reviewer.message.posted` so WebUI and native-TUI surfaces project identical
 * message text.
 */
export function postReviewerMessageAuthority(
  config: BridgeConfig,
  input: { sessionId: string; title?: string; body: string },
) {
  const { sessionId, title, body } = input;
  if (!isReviewer(config.principalRole)) {
    return forbidden(config.principalRole, "post_reviewer_message");
  }
  const access = requireWorkSessionMutation(config, sessionId);
  if (access) return access;
  if (!config.agentMessages) {
    return { content: [{ type: "text" as const, text: "Agent-message store unavailable." }], isError: true as const };
  }
  const session = config.workSessions.get(sessionId);
  if (!session) return { content: [{ type: "text" as const, text: "Session not found." }], isError: true as const };
  if (TERMINAL_REVIEWER_MESSAGE_STATUSES.has(session.status)) {
    return {
      content: [{ type: "text" as const, text: `Session ${sessionId} is terminal (${session.status}); no further worker messages are accepted.` }],
      isError: true as const,
    };
  }
  const run = config.agentRegistry.getRunByWorkSessionId(sessionId);
  if (!run) {
    return {
      content: [{ type: "text" as const, text: "No dispatched run for this session; message the worker after dispatch." }],
      isError: true as const,
    };
  }
  const commit = () => {
    const message = config.agentMessages!.post({
      workSessionId: sessionId,
      runId: run.runId,
      kind: "note",
      author: "reviewer",
      title,
      body,
    });
    const event = config.eventStore.appendEvent({
      type: "reviewer.message.posted",
      sessionId,
      payload: {
        messageId: message.id,
        kind: message.kind,
        author: "reviewer",
        runId: run.runId,
        ...(message.title ? { title: message.title } : {}),
        body: message.body,
        status: message.status,
      },
    }, { publish: false });
    return { message, event };
  };
  const committed = config.db ? config.db.sqlite.transaction(commit)() : commit();
  config.eventStore.publishEvents([committed.event]);
  return {
    content: [{ type: "text" as const, text: `Posted reviewer note ${committed.message.id} to worker on session ${sessionId}.` }],
    structuredContent: { messageId: committed.message.id, status: committed.message.status },
  };
}

/**
 * Shared canonical authority for `resolve_agent_message` and native-surface
 * clarification/blocker replies.
 */
export async function resolveAgentMessageAuthority(
  config: BridgeConfig,
  input: { sessionId: string; messageId: string; deliveryId?: string; settlementCapability?: string; routeEpoch?: number; reply?: string },
) {
  const retryableValidationError = (text: string) => retryableMutationValidationResult({
    content: [{ type: "text" as const, text }],
    isError: true as const,
  });
  const { sessionId, messageId, deliveryId, settlementCapability, routeEpoch, reply } = input;
  const routeAuth = deliveryId && config.db
    ? resolveDeliverySettlementAuthority(config.db, deliveryId)
    : undefined;
  const isRouteDeliveryScoped = routeAuth?.found === true && routeAuth.settlementMode === "delivery_scoped_client";
  const deliveryScopedClient = isRouteDeliveryScoped
    || (config.principalRole === "client" && Boolean(settlementCapability));
  let resolvedPrincipalId = config.connectionContext?.authenticatedPrincipalId ?? config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
  let authorizedRouteEpoch: number | undefined = routeEpoch;
  if (deliveryScopedClient) {
    if (!config.db || !deliveryId || !settlementCapability) {
      return retryableValidationError("Forbidden: delivery-scoped agent message settlement requires exact deliveryId and settlementCapability.");
    }
    const auth = authorizeWebUiClientAgentMessageDelivery({
      database: config.db,
      deliveryId,
      settlementCapability,
      authenticatedPrincipalId: config.connectionContext?.authenticatedPrincipalId ?? config.principalId,
      authenticatedConnectorIdentity: config.connectionContext?.connectorIdentity,
      workSessionId: sessionId,
      messageId,
      routeEpoch,
      allowAlreadySettled: true,
    });
    if (!auth.ok) {
      return retryableValidationError(`Forbidden (${auth.code}): ${auth.message}`);
    }
    authorizedRouteEpoch = auth.envelope.routeEpoch;
    resolvedPrincipalId = config.connectionContext?.authenticatedPrincipalId ?? config.principalId ?? "delivery-scoped-client";
  } else {
    if (!isReviewer(config.principalRole)) {
      return retryableMutationValidationResult(forbidden(config.principalRole, "resolve_agent_message"));
    }
    if (deliveryId || isAutomatedWebUiReviewer(config)) {
      if (!deliveryId || !config.db) {
        return retryableValidationError("Forbidden: automated WebUI message settlement requires an exact deliveryId.");
      }
      const turn = authorizeWebUiTurn({
        database: config.db,
        attemptId: deliveryId,
        authenticatedPrincipalId: config.connectionContext?.authenticatedPrincipalId ?? config.principalId,
        expectedProtocol: "kontrol.webui-agent-message.v1",
        workSessionId: sessionId,
        resourceId: messageId,
        allowAlreadySettled: true,
      });
      if (!turn.ok) {
        return retryableValidationError(`Forbidden (${turn.code}): ${turn.message}`);
      }
      authorizedRouteEpoch = turn.routeEpoch;
    } else {
      const access = requireWorkSessionMutation(config, sessionId);
      if (access) return retryableMutationValidationResult(access);
    }
  }
  if (!config.agentMessages) {
    return retryableValidationError("Agent-message store unavailable.");
  }
  const existing = config.agentMessages.get(messageId);
  if (!existing || existing.workSessionId !== sessionId) {
    return retryableValidationError("Message not found for this session.");
  }
  if (reply !== undefined && !reply.trim()) {
    return retryableValidationError("Consultation reply must not be empty or whitespace-only.");
  }
  if ((deliveryScopedClient || deliveryId) && !reply?.trim()) {
    return retryableValidationError("Browser-delivered consultation settlement requires a non-empty reply answering the worker's clarification or blocker.");
  }
  if (reply && reply.trim()) {
    const committedReply = commitCanonicalConsultationReply(
      {
        db: config.db,
        agentMessages: config.agentMessages,
        agentRegistry: config.agentRegistry,
        eventStore: config.eventStore,
        dispatchOutbox: config.dispatchOutbox,
      },
      {
        messageId,
        workSessionId: sessionId,
        body: reply,
        reviewerPrincipalId: resolvedPrincipalId,
        onBeforeCommit: ({ reply: accepted }) => {
          if (deliveryId && config.db) {
            const routeRow = config.reviewRoutes?.getRouteBySession(sessionId);
            const observedConnector = config.connectionContext?.connectorIdentity?.trim() || undefined;
            recordDeliverySettlementCommit(config.db, {
              deliveryId,
              protocol: "kontrol.webui-agent-message.v1",
              authorityKind: deliveryScopedClient ? "delivery_scoped_client" : "authenticated_reviewer",
              principalId: resolvedPrincipalId,
              ...(observedConnector ? { connectorIdentity: observedConnector } : {}),
              provider: routeRow?.webuiProvider ?? "chatgpt",
              settlementMode: routeRow?.settlementMode ?? (deliveryScopedClient ? "delivery_scoped_client" : "reviewer_only"),
              ...(settlementCapability ? { capabilitySha256: sha256Hex(settlementCapability) } : {}),
              normalizedRequestSha256: hashNormalizedSettlementRequest("resolve_agent_message", input),
              resourceId: messageId,
              workSessionId: sessionId,
              routeId: routeRow?.id,
              routeEpoch: authorizedRouteEpoch ?? routeRow?.routeEpoch ?? 1,
              outcomeId: accepted.id,
              result: {
                content: [{ type: "text", text: `Reply ${accepted.id} saved; awaiting agent acknowledgement.` }],
                structuredContent: { messageId, replyId: accepted.id, status: accepted.status },
              },
            });
          }
        },
      },
    );
    if (!committedReply.ok) {
      return retryableValidationError(committedReply.message);
    }
    const route = config.reviewRoutes?.getRouteBySession(sessionId);
    if (route?.deliveryTransport === "native_cdp") {
      const freshTargets = config.reviewBrowserJobs?.settleForAgentMessage({
        agentMessageId: messageId,
        routeEpoch: authorizedRouteEpoch ?? route.routeEpoch,
      }) ?? [];
      for (const target of freshTargets) {
        await config.reviewBrowserController?.closeFreshTurnTarget(target.profileId, target.targetId).catch(() => undefined);
      }
    }
    return {
      content: [{ type: "text" as const, text: `Reply ${committedReply.reply.id} saved; awaiting agent acknowledgement.` }],
      structuredContent: { messageId, replyId: committedReply.reply.id, status: committedReply.reply.status },
    };
  }
  const commit = () => {
    const resolution = config.agentMessages!.resolve(messageId);
    const event = resolution.changed
      ? config.eventStore.appendEvent({
          type: "agent.message.resolved",
          sessionId,
          payload: { messageId, replyToKind: existing.kind },
        }, { publish: false })
      : undefined;
    return { resolved: resolution.message, changed: resolution.changed, event };
  };
  const committed = config.db ? config.db.sqlite.transaction(commit)() : commit();
  if (committed.event) config.eventStore.publishEvents([committed.event]);
  const resolved = committed.resolved;
  if (committed.changed === false) {
    return {
      content: [{ type: "text" as const, text: `Message ${messageId} was already resolved; no change recorded.` }],
      structuredContent: { messageId, status: resolved?.status ?? "resolved" },
    };
  }
  return {
    content: [{ type: "text" as const, text: `Resolved ${messageId}.` }],
    structuredContent: { messageId, status: resolved?.status ?? "resolved" },
  };
}

export function registerMessageTools(server: McpServer, config: BridgeConfig): void {
  registerMutationAppTool(
    server,
    "post_agent_message",
    {
      title: "Post message to WebUI",
      description: "Send a general message or artifact from the worker to the WebUI: ask for clarification, report a blocker, publish a finding, submit an artifact, or leave a note. Durable and ordered — the WebUI receives it live and can re-list it after a reload. Use kind='clarification_request' or 'blocker' when you need a human to act (these show as open until resolved).",
      inputSchema: {
        sessionId: z.string().describe("Work session ID."),
        kind: z.enum(AGENT_MESSAGE_KINDS as [string, ...string[]]).describe("Message kind."),
        title: z.string().optional().describe("Short headline."),
        body: z.string().optional().describe("Message text / question / description."),
        data: z.record(z.string(), z.unknown()).optional().describe("Structured payload: artifact ref, finding evidence, or answer options."),
        expectsReply: z.boolean().optional().describe("Set true when this gating message requires an explicit reviewer reply."),
        resumeOnReply: z.boolean().optional().describe("Set true only when the worker is explicitly blocked waiting and should be resumed on reply delivery."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { messageId: z.string(), status: z.string(), kind: z.string() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ sessionId, kind, title, body, data, expectsReply, resumeOnReply }) => {
      // Agent-message creation is worker-only. Ordinary clients must use a
      // separately authorized reviewer capability, never this agent-author path.
      if (config.principalRole !== "worker") {
        return forbidden(config.principalRole, "post_agent_message");
      }
      if (!config.agentMessages) {
        return { content: [{ type: "text" as const, text: "Agent-message store unavailable." }], isError: true };
      }
      const session = config.workSessions.get(sessionId);
      if (!session) return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };
      const TERMINAL_MESSAGE_STATUSES = new Set(["approved", "rejected", "cancelled", "failed", "failed_protocol"]);
      if (TERMINAL_MESSAGE_STATUSES.has(session.status)) {
        return { content: [{ type: "text" as const, text: `Session ${sessionId} is terminal (${session.status}); no further worker messages are accepted.` }], isError: true };
      }
      // F02: message creation is a worker delivery action and must never use
      // the permissive legacy worker read branch.
      const bind = requireWorkerDeliveryBinding(config, sessionId);
      if (bind) return bind;

      const run = config.agentRegistry.getRunByWorkSessionId(sessionId);
      const commit = () => {
        const message = config.agentMessages!.post({
          workSessionId: sessionId,
          runId: run?.runId,
          kind: kind as (typeof AGENT_MESSAGE_KINDS)[number],
          author: config.principalRole === "worker" ? "worker" : "agent",
          title,
          body,
          data: { ...data, expectsReply: expectsReply === true, resumeOnReply: resumeOnReply === true },
        });
        let browserWakeQueued = false;
        // Trigger a WebUI browser turn for messages requiring action (clarification,
        // blocker, or explicit expectsReply=true). Plain notes/artifacts do not burn a tab.
        const requiresWebUiAction = kind === "clarification_request" || kind === "blocker" || expectsReply === true;
        if (requiresWebUiAction) {
          const route = config.reviewRoutes?.getRouteBySession(sessionId);
          // K-WAKE-R6-007 & K-WAKE-R6-006: Select external consultation transport
          // BEFORE checking residual browser-thread state, and persist canonical
          // immutable packetSha256 at admission!
          if (route && config.db && isExternalReviewerTransport(route.reviewerTransport)) {
            const admittedPacket = createInvocationProtocolPacketReader({
              db: config.db,
              agentMessages: config.agentMessages,
            }).readConsultation({
              resourceId: message.id,
              protocol: "kontrol.webui-agent-message.v1",
              workSessionId: sessionId,
              workspaceSessionId: session.workspaceSessionId,
            });
            if (admittedPacket.ok) {
              const broker = createReviewerInvocationBroker({
                db: config.db,
                invocations: new ReviewerInvocationStore(config.db),
                dispatchOutbox: config.dispatchOutbox,
              });
              broker.enqueue({
                routeId: route.id,
                routeEpoch: route.routeEpoch,
                resourceKind: "consultation",
                resourceId: message.id,
                resourceRevision: 1,
                workSessionId: sessionId,
                workspaceSessionId: session.workspaceSessionId,
                packetSha256: admittedPacket.canonicalPacketSha256,
                protocol: "kontrol.webui-agent-message.v1",
                purpose: "consultation",
                enrollmentId: route.enrollmentId,
                invocationMode: route.invocationMode ?? deriveInvocationMode(route.reviewerTransport),
                transport: route.reviewerTransport,
                contextPolicy: route.contextPolicy ?? deriveContextPolicyFromRouteMode(route.mode),
              });
              browserWakeQueued = true;
            }
          } else {
            const thread = route && route.deliveryTransport === "native_cdp"
              ? config.reviewThreads?.getForRoute(route.id, route.routeEpoch)
              : undefined;
            if (thread) {
              const queued = config.reviewThreads?.queueAgentMessage({
                threadId: thread.id, agentMessageId: message.id,
                kind: (kind === "clarification_request" || kind === "blocker" ? kind : "note"), title, body,
              });
              if (queued && route?.browserProfileId) {
                config.dispatchOutbox?.enqueue({
                  eventType: "reviewer.browser_turn.ready",
                  aggregateId: queued.id,
                  aggregateRevision: queued.revision,
                  payload: { messageId: queued.id, threadId: thread.id, profileId: route.browserProfileId, provider: route.webuiProvider?.trim().toLowerCase() || "chatgpt", routeEpoch: route.routeEpoch, revision: queued.revision },
                });
                browserWakeQueued = true;
              }
            }
          }
        }
        if (expectsReply === true) {
          config.agentMessages!.waitForReply({
            messageId: message.id,
            workSessionId: sessionId,
            runId: run?.runId,
            attempt: run?.attemptNumber ?? 1,
            expectsReply: true,
            resumeOnReply: resumeOnReply === true,
          });
        }
        // The event is inserted in the same SQLite transaction as the message;
        // publish only after commit so a live WebUI can never observe a
        // projection event whose durable message row rolled back.
        const event = config.eventStore.appendEvent({
          type: "agent.message.posted",
          sessionId,
          payload: {
            messageId: message.id,
            kind: message.kind,
            title: message.title,
            body: message.body,
            status: message.status,
            expectsReply: message.data.expectsReply === true,
            resumeOnReply: message.data.resumeOnReply === true,
            runId: run?.runId,
            ...(run?.agentId ? { agentId: run.agentId } : {}),
            ...(run?.agentName ? { agentName: run.agentName } : {}),
          },
        }, { publish: false });
        return { message, event, browserWakeQueued };
      };
      const committed = config.db ? config.db.sqlite.transaction(commit)() : commit();
      config.eventStore.publishEvents([committed.event]);
      const message = committed.message;
      return {
        content: [{ type: "text" as const, text: `Posted ${message.kind} (${message.id})${committed.browserWakeQueued ? "; the bound reviewer conversation was queued" : ""}.` }],
        structuredContent: { messageId: message.id, status: message.status, kind: message.kind },
      };
    },
  );

  registerMutationAppTool(
    server,
    "post_reviewer_message",
    {
      title: "Post message to worker",
      description: "Send a reviewer message to the worker on an active work session. Durable and ordered — the worker retrieves it via list_agent_messages or get_work_result and a live event waiter (await_work_session_events) sees reviewer.message.posted. This does not by itself resume a worker parked on await_agent_reply: to answer a clarification/blocker and resume that worker, use resolve_agent_message with reply text; to direct a new review round, use provide_review_feedback. Fails closed on terminal sessions or sessions with no dispatched run.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID."),
        title: z.string().optional().describe("Short headline."),
        body: z.string().min(1).describe("Message text for the worker."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { messageId: z.string(), status: z.string() },
      _meta: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    config,
    async (input) => postReviewerMessageAuthority(config, input),
  );

  registerAppTool(
    server,
    "list_agent_messages",
    {
      title: "List agent messages",
      description: "List durable agent→WebUI messages/artifacts for a work session (clarification requests, blockers, findings, artifacts, notes). Use for WebUI rehydration and to surface open questions/blockers awaiting a reply.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID."),
        openOnly: z.boolean().optional().describe("Only return unresolved gating messages (questions/blockers)."),
      },
      outputSchema: {
        messages: z.array(z.object({
          messageId: z.string(),
          kind: z.string(),
          author: z.string(),
          title: z.string().optional(),
          body: z.string().optional(),
          status: z.string(),
          createdAt: z.string(),
        })),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId, openOnly }) => {
      const denied = requireWorkSessionRead(config, sessionId);
      if (denied) return denied;
      if (!config.agentMessages) {
        return { content: [{ type: "text" as const, text: "Agent-message store unavailable." }], isError: true };
      }
      const messages = config.agentMessages.list(sessionId, { openOnly });
      return {
        content: [{ type: "text" as const, text: `${messages.length} message(s).` }],
        structuredContent: {
          messages: messages.map((m) => ({
            messageId: m.id,
            kind: m.kind,
            author: m.author,
            title: m.title,
            body: m.body,
            status: m.status,
            createdAt: m.createdAt,
          })),
        },
      };
    },
  );

  registerMutationAppTool(
    server,
    "resolve_agent_message",
    {
      title: "Resolve agent message",
      description: "Mark an open clarification request or blocker as resolved (e.g. after the reviewer has answered it). Optional reply text is delivered back to the worker as a durable event.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID."),
        messageId: z.string().describe("The agent message to resolve."),
        deliveryId: z.string().min(1).optional().describe("Exact WebUI browser deliveryId when settling from an automated fresh/pinned WebUI turn."),
        settlementCapability: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional().describe("Opaque capability included only in the exact browser-delivered agent-message packet. Valid only for that consultation delivery."),
        routeEpoch: z.number().int().positive().optional().describe("Exact routeEpoch of the browser consultation delivery."),
        reply: z.string().optional().describe("Answer / resolution text sent back to the worker."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { messageId: z.string(), status: z.string() },
      _meta: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    config,
    async (input) => resolveAgentMessageAuthority(config, input),
  );
}
