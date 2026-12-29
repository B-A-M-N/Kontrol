/**
 * Event-driven waiting tools (session events, terminal wait, workspace events)
 *
 * Extracted verbatim from the original acp-bridge.ts god module (P0 refactor):
 * this capability module owns one semantic slice of the reviewer/worker
 * control-plane API and receives the same typed BridgeConfig context.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "./context.js";
import { forbidden, isReviewer, liveOwnerContextId, requireWorkSessionRead, workspaceAppModelAndAppMeta } from "./shared.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import { currentMcpRequestSignal } from "../mcp/request-context.js";
import { workSessionTerminalOutcome, resolveLogicalTerminalOutcome } from "../work-session-lifecycle.js";
import { isTerminalWorkSessionStatus } from "../work-sessions/types.js";
import {
  nativeSurfaceActionSchema,
  parseNativeSurfaceCapability,
  projectKontrolEventsForCapability,
  type NativeSurfaceCapability,
} from "../native-surface/index.js";

function negotiatedNativeSurfaceCapability(
  server: McpServer,
  config: BridgeConfig,
): NativeSurfaceCapability | undefined {
  return (
    config.connectionContext?.nativeSurfaceCapability
    ?? parseNativeSurfaceCapability(config.connectionContext?.clientCapabilities)
    ?? parseNativeSurfaceCapability(server.server?.getClientCapabilities?.() as { extensions?: Record<string, unknown> } | undefined)
  );
}

// Keep the normal Workspace App heartbeat below common intermediary idle
// limits. Callers may request a shorter bounded wait, but the default must not
// leave a POST response silent long enough for a tunnel or host proxy to reap it.
export const DEFAULT_WORKSPACE_EVENT_WAIT_MS = 18_000;

export function registerEventTools(server: McpServer, config: BridgeConfig): void {
  registerAppTool(
    server,
    "await_work_session_events",
    {
      title: "Await work session events",
      description: "Blocking, host-authenticated read of durable work-session events after a given seq. Returns immediately when an event arrives, or after timeoutMs (a liveness heartbeat, not 'nothing happened'). Used by the WebUI watcher to receive activity without polling.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID to watch."),
        afterSeq: z.number().int().min(0).default(0).describe("Return events strictly after this seq."),
        timeoutMs: z.number().int().min(1000).max(120_000).default(55_000).describe("Max wait in ms before returning (liveness timeout)."),
      },
      outputSchema: {
        events: z.array(z.object({
          seq: z.number(),
          id: z.string(),
          type: z.string(),
          sessionId: z.string(),
          workspaceSessionId: z.string().optional(),
          payload: z.record(z.string(), z.unknown()),
          createdAt: z.string(),
        })),
        nextSeq: z.number(),
        terminal: z.boolean(),
        nativeSurfaceActions: z.array(nativeSurfaceActionSchema).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId, afterSeq, timeoutMs }) => {
      const access = requireWorkSessionRead(config, sessionId);
      if (access) return access;
      const session = config.workSessions.get(sessionId);
      if (!session) {
        return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };
      }
      const waitStartedAt = performance.now();
      const events = await config.eventStore.waitForEventsAfter(sessionId, afterSeq, timeoutMs, currentMcpRequestSignal());
      config.onPhaseTiming?.("event.session_wait", performance.now() - waitStartedAt);
      const terminal = events.some((event) => Boolean(workSessionTerminalOutcome(event.type, session.completionPolicy)));
      const nextSeq = events.length ? events[events.length - 1].seq : afterSeq;
      const mappedEvents = events.map((e) => ({
        seq: e.seq,
        id: e.id,
        type: e.type,
        sessionId: e.sessionId,
        workspaceSessionId: e.workspaceSessionId,
        payload: e.payload,
        createdAt: e.createdAt,
      }));
      const nativeSurfaceCap = negotiatedNativeSurfaceCapability(server, config);
      const nativeSurfaceActions = nativeSurfaceCap
        ? projectKontrolEventsForCapability(mappedEvents, nativeSurfaceCap, {
            resolveApprovalPresentation: config.resolveApprovalPresentation,
          })
        : undefined;
      return {
        content: [{ type: "text" as const, text: `${events.length} event(s) after seq ${afterSeq}; terminal=${terminal}.` }],
        structuredContent: {
          events: mappedEvents,
          nextSeq,
          terminal,
          ...(nativeSurfaceActions !== undefined ? { nativeSurfaceActions } : {}),
        },
      };
    },
  );

  registerAppTool(
    server,
    "await_work_session_terminal",
    {
      title: "Await work session terminal",
      description: "Wait for a terminal lifecycle event or report the already-settled session. A worker turn is not reviewer approval. When no new event was observed, nextSeq stays unchanged.",
      inputSchema: {
        sessionId: z.string().describe("Work session ID to watch."),
        afterSeq: z.number().int().min(0).default(0).describe("Return terminal events strictly after this seq."),
        timeoutMs: z.number().int().min(0).max(300_000).default(120_000).describe("Max wait in ms before returning pending; zero reads the current state and backlog."),
      },
      outputSchema: { status: z.string(), terminal: z.boolean(), successful: z.boolean(), eventObserved: z.boolean(), eventType: z.string().optional(), nextSeq: z.number(), reconciliationRequired: z.boolean().optional() },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId, afterSeq, timeoutMs }) => {
      const access = requireWorkSessionRead(config, sessionId);
      if (access) return access;
      const session = config.workSessions.get(sessionId);
      if (!session) return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };
      const waitStartedAt = performance.now();
      const event = await config.eventStore.waitForMatchingEventAfter(
        sessionId,
        afterSeq,
        (candidate) => Boolean(workSessionTerminalOutcome(candidate.type, session.completionPolicy)),
        isTerminalWorkSessionStatus(session.status) ? 0 : timeoutMs,
        currentMcpRequestSignal(),
      );
      config.onPhaseTiming?.("event.terminal_wait", performance.now() - waitStartedAt);
      const latest = config.workSessions.get(sessionId);
      const denied = requireWorkSessionRead(config, sessionId);
      if (denied) return denied;
      if (!latest) return { content: [{ type: "text" as const, text: "Session not found." }], isError: true };
      const status = latest.status;
      const logical = resolveLogicalTerminalOutcome(latest, config.eventStore);
      const { terminal, reconciliationRequired } = logical;
      return {
        content: [{ type: "text" as const, text: reconciliationRequired
          ? "Lifecycle receipts disagree; reconciliation is required."
          : terminal ? `Terminal: ${status}` : "Still pending." }],
        structuredContent: {
          status,
          terminal,
          successful: logical.successful === true,
          eventObserved: Boolean(event),
          eventType: event?.type,
          nextSeq: event?.seq ?? afterSeq,
          ...(reconciliationRequired ? { reconciliationRequired } : {}),
        },
      };
    },
  );

  registerAppTool(
    server,
    "await_workspace_events",
    {
      title: "Await workspace events",
      description: "Blocking, host-authenticated read of durable events across all work sessions in one workspace/project. Use one cursor instead of keeping a long-poll connection open for every parked session.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace or project identifier from open_workspace."),
        afterSeq: z.number().int().min(0).default(0).describe("Return events strictly after this global event sequence."),
        timeoutMs: z.number().int().min(0).max(120_000).default(DEFAULT_WORKSPACE_EVENT_WAIT_MS).describe("Max wait in ms before returning. 0 is a genuine immediate read: return the current backlog after the cursor without waiting (the Workspace App reconnect replay uses this)."),
      },
      outputSchema: {
        events: z.array(z.object({
          seq: z.number(),
          id: z.string(),
          type: z.string(),
          sessionId: z.string(),
          workspaceSessionId: z.string().optional(),
          payload: z.record(z.string(), z.unknown()),
          createdAt: z.string(),
        })),
        nextSeq: z.number(),
        nativeSurfaceActions: z.array(nativeSurfaceActionSchema).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, afterSeq, timeoutMs }) => {
      if (!isReviewer(config.principalRole)) {
        return forbidden(config.principalRole, "await_workspace_events");
      }
      const startedAt = performance.now();
      try {
      // Fail early for a typo rather than parking a waiter that can never
      // receive an event. The store still accepts project IDs as aliases.
      try {
        config.workspaces.getWorkspace(workspaceId);
      } catch {
        // A project alias may not be present in the in-memory registry; the
        // event-store query below validates it by returning an empty stream.
      }
      const owner = liveOwnerContextId(config);
      const authenticatedGlobalRecovery = config.principalRole === "reviewer"
        && config.connectionContext?.globalRecoveryCapability === true;
      // A-004: ANY authenticated reviewer surface long-polling workspace
      // events is a live attention target — not only the global-recovery
      // path. The identity scopes the observation (reviewer context,
      // transport instance, connection generation) for delivery targeting
      // and reconciliation; it never grants authorization. Conversation-
      // scoped surfaces still receive only their owner's events below.
      const authenticatedSurface = config.principalRole === "reviewer";
      const attentionTarget = authenticatedSurface
        ? {
            reviewerContextId: config.connectionContext?.reviewerContextId
              ?? `owner:${config.connectionContext?.trustedOwnerContextId ?? owner ?? config.principalId ?? "unknown"}`,
            surfaceInstanceId: config.connectionContext?.transportSessionId
              ?? config.connectionContext?.mcpSessionId
              ?? "unknown-surface",
            connectionGeneration: String(config.connectionContext?.reviewerContextGeneration ?? 0),
          }
        : undefined;
      if (attentionTarget) {
        config.onApprovalAttentionTargetIdentity?.(workspaceId, attentionTarget, true);
      } else if (authenticatedGlobalRecovery) {
        config.onApprovalAttentionTarget?.(workspaceId, true);
      }
      // The cursor is over the inspected workspace stream, not the filtered
      // response. Advancing only past visible events makes foreign-owner
      // events refetched forever on the next poll.
      let rawEvents;
      try {
        rawEvents = await config.eventStore.waitForWorkspaceEventsAfter(workspaceId, afterSeq, timeoutMs, currentMcpRequestSignal());
      } finally {
        if (attentionTarget) {
          config.onApprovalAttentionTargetIdentity?.(workspaceId, attentionTarget, false);
        } else if (authenticatedGlobalRecovery) {
          config.onApprovalAttentionTarget?.(workspaceId, false);
        }
      }
      const events = rawEvents.filter((event) => {
        // Workspace-level direct-MCP attention has no work-session owner by
        // design. Expose only this non-authoritative wake-up to an explicitly
        // global-recovery reviewer; approval contents and decisions still go
        // through the owner-scoped Approval Center tools and presentation gate.
        if (authenticatedGlobalRecovery && event.type === "reviewer.approval_attention.ready") return true;
        if (!owner) return true;
        const session = event.sessionId ? config.workSessions.get(event.sessionId) : undefined;
        const payloadOwner = typeof event.payload.ownerContextId === "string" ? event.payload.ownerContextId : undefined;
        if (payloadOwner) return payloadOwner === owner;
        if (session?.ownerContextId) return session.ownerContextId === owner;
        // Unknown provenance is not safe to expose to a conversation-scoped
        // reviewer. The ownerless global reviewer above is the only surface
        // allowed to inspect unscoped legacy events.
        return false;
      });
      const nextSeq = rawEvents.length ? rawEvents[rawEvents.length - 1].seq : afterSeq;
      const mappedEvents = events.map((event) => ({
        seq: event.seq,
        id: event.id,
        type: event.type,
        sessionId: event.sessionId,
        workspaceSessionId: event.workspaceSessionId,
        payload: event.payload,
        createdAt: event.createdAt,
      }));
      const nativeSurfaceCap = negotiatedNativeSurfaceCapability(server, config);
      const nativeSurfaceActions = nativeSurfaceCap
        ? projectKontrolEventsForCapability(mappedEvents, nativeSurfaceCap, {
            resolveApprovalPresentation: config.resolveApprovalPresentation,
          })
        : undefined;
      return {
        content: [{ type: "text" as const, text: `${events.length} workspace event(s) after seq ${afterSeq}.` }],
        structuredContent: {
          events: mappedEvents,
          nextSeq,
          ...(nativeSurfaceActions !== undefined ? { nativeSurfaceActions } : {}),
        },
      };
      } finally {
        config.onPhaseTiming?.("event.workspace_wait", performance.now() - startedAt);
      }
    },
  );
}
