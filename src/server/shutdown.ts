/**
 * Server shutdown orchestration: per-transport close with deadline, the
 * single finalizeClose drain of every subsystem, and the soft drain that
 * rejects new admission before closing live transports. Extracted verbatim
 * from src/server.ts (P1.2); the createServer closures become an explicit
 * dependency object.
 */
import type { Transport } from "../mcp/workspace-server.js";
import type { McpServer } from "@modelcontextprotocol/server";
import type { McpSessionState, RunningServer } from "./mcp-session-state.js";
import type { McpAdmission } from "./mcp-admission.js";
import type { McpSessionLifecycle } from "./mcp-session-lifecycle.js";
import type { DatabaseHandle } from "../db/client.js";
import type { ServerConfig } from "../config.js";

export class McpDrainIncompleteError extends Error {
  constructor(active: number, weight: number) {
    super(`MCP drain remains fenced: ${active} active request(s), admission weight ${weight}; stores and runtime ownership remain open`);
    this.name = "McpDrainIncompleteError";
  }
}

export interface ShutdownDeps {
  readonly config: ServerConfig;
  readonly db: DatabaseHandle;
  readonly transports: Map<string, Transport>;
  readonly mcpServers: Map<string, McpServer>;
  readonly mcpSessions: Map<string, McpSessionState>;
  readonly sessionLifecycle: McpSessionLifecycle;
  readonly mcpAdmission: McpAdmission;
  readonly mcpWaiterAdmission: McpAdmission;
  readonly mcpResourceAdmission: McpAdmission;
  readonly startupReconciliation: { stop(): void };
  readonly maintenance: { stop(): void };
  readonly reviewCheckpoints: { drain(): Promise<unknown> };
  readonly reviewBrowserController?: { close(): Promise<void> };
  readonly reviewerTurnDispatcher?: { stopAndDrain(): Promise<void> };
  readonly approvalAttentionDispatcher?: { stop(): void };
  readonly dispatcher: { stop(): void } | undefined;
  readonly supervisorRuntime: { stop(): void } | undefined;
  readonly replyDispatcher: { stop(): void } | undefined;
  readonly scheduledJobRuntime: { stop(): void } | undefined;
  readonly supervisorRuns: { close(): void };
  readonly mcpSessionChurnTimer: ReturnType<typeof setInterval>;
  readonly shuttingDown: { value: boolean };
  readonly oauthProvider: { close(): void } | null;
  readonly workspaceStore: { close?(): void };
  readonly workSessions: { close?(): void };
  readonly agentRegistry: { drain?(): Promise<unknown>; close(): void };
  readonly eventStore: { close(): void };
  readonly continuationManager: { close(): void };
  readonly dispatchOutbox: { close(): void };
  readonly processSessions: { shutdown(): Promise<unknown> };
  readonly shutdownMissionVerifiers: () => Promise<unknown>;
  readonly integrity: { stop(): Promise<unknown> };
}

/**
 * The returned object satisfies the createServer return contract: `close`
 * finalizes every subsystem; `drain` first rejects new MCP admission so long
 * polls wake before the Node HTTP server waits on connection closure.
 */
export function createShutdownController(deps: ShutdownDeps): Pick<RunningServer, "close" | "drain"> {
  const {
    transports,
    mcpServers,
    mcpSessions,
    sessionLifecycle,
    mcpAdmission,
    mcpWaiterAdmission,
    mcpResourceAdmission,
    startupReconciliation,
    maintenance,
  } = deps;
  let closed = false;
  let draining: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  let stage: "RUNNING" | "DRAINING" | "QUIESCENT" | "CLOSING" | "STOPPED" = "RUNNING";
  const { recordMcpSessionEnd } = sessionLifecycle;
  const closeTransport = async (transport: Transport): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => transport.close()),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_000); }),
      ]);
    } catch {
      // A transport that rejects during drain is already unusable; continue
      // closing the rest of the generation.
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const finalizeClose = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      stage = "CLOSING";
      const errors: Array<{ phase: string; error: unknown }> = [];
      // P0-C: a timed-out promise is not a cancelled operation. Phases with
      // outstanding durable-state ownership are critical: once one fails,
      // every later durable-store close is fenced (skipped) so teardown can
      // never close a store underneath still-running work. The supervisor is
      // expected to terminate the fenced generation; the rejection below
      // names the unfinished phase and every fenced store.
      const CRITICAL_PHASES = new Set([
        "review-checkpoints",
        "event-store",
        "continuations",
        "dispatch-outbox",
        "process-sessions",
        "work-sessions",
        "workspace-store",
        "database",
      ]);
      // Closing one of these stores while an earlier critical phase is still
      // (possibly) running is the use-after-close this fencing prevents.
      const STORE_CLOSE_PHASES = new Set([
        "event-store",
        "continuations",
        "dispatch-outbox",
        "work-sessions",
        "workspace-store",
        "database",
      ]);
      let criticalFailure: string | null = null;
      const fencedStores: string[] = [];
      const phase = async (name: string, action: () => unknown, timeoutMs = 5_000): Promise<void> => {
        if (criticalFailure && STORE_CLOSE_PHASES.has(name)) {
          fencedStores.push(name);
          return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.resolve().then(action),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`${name} shutdown timed out`)), timeoutMs);
            }),
          ]);
        } catch (error) {
          errors.push({ phase: name, error });
          if (CRITICAL_PHASES.has(name) && !criticalFailure) {
            criticalFailure = name;
          }
        } finally {
          if (timer) clearTimeout(timer);
        }
      };

      await phase("startup-reconciliation", () => startupReconciliation.stop());
      await phase("maintenance", () => maintenance.stop());
      // P0 #4: Drain in-flight filesystem capture transactions before exit. A
      // graceful stop finishes active publishes and clears their staging; a hard
      // kill is covered by the durable transaction journal on next startup.
      await phase("review-checkpoints", () => deps.reviewCheckpoints.drain());
      await phase("review-browser-turn-dispatcher", () => deps.reviewerTurnDispatcher?.stopAndDrain(), 6_000);
      await phase("review-browser-controller", () => deps.reviewBrowserController?.close());
      await phase("approval-attention-dispatcher", () => deps.approvalAttentionDispatcher?.stop());
      await phase("dispatcher", () => deps.dispatcher?.stop());
      await phase("reply-dispatcher", () => deps.replyDispatcher?.stop());
      await phase("scheduled-job-runtime", () => deps.scheduledJobRuntime?.stop());
      await phase("supervisor-runtime", () => deps.supervisorRuntime?.stop());
      await phase("supervisor-runs", () => deps.supervisorRuns.close());
      await phase("mcp-admission", () => mcpAdmission.close());
      await phase("mcp-waiter-admission", () => mcpWaiterAdmission.close());
      await phase("mcp-resource-admission", () => mcpResourceAdmission.close());
      await phase("mcp-timers", () => {
        clearInterval(sessionLifecycle.reaper);
        clearInterval(sessionLifecycle.memorySampler);
        clearInterval(deps.mcpSessionChurnTimer);
      });
      await phase("mcp-session-records", () => {
        const shutdownAt = Date.now();
        for (const state of mcpSessions.values()) {
          try {
            state.closing = true;
            recordMcpSessionEnd(state, "server_shutdown", shutdownAt);
          } catch (error) {
            errors.push({ phase: "mcp-session-record", error });
          }
        }
      });
      await phase("mcp-transports", () => Promise.all([...transports.values()].map(closeTransport)));
      transports.clear();
      mcpServers.clear();
      mcpSessions.clear();
      await phase("mission-verifiers", () => deps.shutdownMissionVerifiers());
      await phase("event-store", () => deps.eventStore.close());
      await phase("continuations", () => deps.continuationManager.close());
      await phase("dispatch-outbox", () => deps.dispatchOutbox.close());
      await phase("process-sessions", () => deps.processSessions.shutdown());
      await phase("agent-drain", () => deps.agentRegistry.drain?.());
      await phase("oauth-provider", () => deps.oauthProvider?.close());
      await phase("workspace-store", () => deps.workspaceStore.close?.());
      await phase("work-sessions", () => deps.workSessions?.close?.());
      await phase("agent-registry", () => deps.agentRegistry.close());
      await phase("integrity", () => deps.integrity.stop());
      await phase("database", () => deps.db.close());
      if (criticalFailure || errors.length > 0) {
        const fenced = fencedStores.length > 0 ? ` fenced store close(s): ${fencedStores.join(", ")}` : "";
        throw new AggregateError(
          errors.map(({ error }) => error),
          `Kontrol shutdown completed with ${errors.length} failed phase(s)` +
          (criticalFailure ? `; critical phase "${criticalFailure}" unfinished — dependent stores left open for supervisor termination;${fenced}` : ""),
        );
      }
    })().finally(() => {
      closed = true;
      stage = "STOPPED";
    });
    return closePromise;
  };
  return {
    close: finalizeClose,
    drain: async () => {
      if (closed) return;
      if (draining) return draining;
      draining = (async () => {
        stage = "DRAINING";
        // Fence new work first. Existing handlers retain permits until their
        // SDK operation really settles; stores and transports stay open while
        // that ownership drains.
        deps.shuttingDown.value = true;
        mcpAdmission.close();
        mcpWaiterAdmission.close();
        mcpResourceAdmission.close();
        // Drain executions before closing transports. Passive long polls and
        // SSE watchers are intentionally woken after executions quiesce; waiting
        // for them first would keep shutdown asleep until the full watcher TTL.
        const executionDeadline = Date.now() + deps.config.mcpShutdownDrainMs;
        while (Date.now() < executionDeadline) {
          const active = mcpAdmission.getStats?.().active ?? 0;
          if (active === 0) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const activeExecution = mcpAdmission.getStats?.();
        if ((activeExecution?.active ?? 0) > 0) {
          throw new McpDrainIncompleteError(activeExecution!.active, activeExecution!.activeWeight);
        }
        stage = "QUIESCENT";
        const activeTransports = [...transports.values()];
        for (const state of mcpSessions.values()) state.closing = true;
        await Promise.all(activeTransports.map(closeTransport));

        // Closing transports wakes passive MCP waiters. Workspace App resource
        // reads do not own those transports, so give both passive pools their
        // own bounded completion window before any dependent store is closed.
        const passiveDeadline = Date.now() + deps.config.mcpShutdownDrainMs;
        while (Date.now() < passiveDeadline) {
          const active = (mcpWaiterAdmission.getStats?.().active ?? 0)
            + (mcpResourceAdmission.getStats?.().active ?? 0);
          if (active === 0) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const remaining = [mcpWaiterAdmission, mcpResourceAdmission]
          .map((admission) => admission.getStats?.())
          .filter((stats) => (stats?.active ?? 0) > 0);
        if (remaining.length > 0) {
          const active = remaining.reduce((sum, stats) => sum + (stats?.active ?? 0), 0);
          const weight = remaining.reduce((sum, stats) => sum + (stats?.activeWeight ?? 0), 0);
          throw new McpDrainIncompleteError(active, weight);
        }
        await finalizeClose();
      })().catch((error) => {
        draining = undefined;
        throw error;
      });
      return draining;
    },
  };
}
