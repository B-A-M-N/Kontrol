/**
 * Shared workspace-tool execution envelope factories: durable tool-event
 * attribution and the checkpoint mutation barrier. Extracted verbatim from
 * src/mcp/workspace-server.ts (P1.3); the createMcpServer closures become
 * explicit factories over an explicit dependency object.
 */
import { performance } from "node:perf_hooks";
import type { ServerConfig } from "../config.js";
import { logEvent } from "../logger.js";
import { redactedPreview } from "../redaction.js";
import { redactValue, shellTelemetrySync } from "../redaction.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import type { createReviewCheckpointManager } from "../review-checkpoints.js";
import type { createWorkSessionManager } from "../work-sessions.js";
import type { EventStore } from "../event-log.js";
import { recordDegradedAudit } from "./tool-logging.js";
import { contentText, type ToolContent } from "./tool-result.js";
import { toolNames } from "./tool-names.js";
import { WorkspaceMutationAuthorityError, WorkspaceMutationBlockedError } from "./mutation-barrier.js";
import type { ConnectionContext } from "./connection-context.js";
import { assertWorkerWorkspaceBinding } from "./process-tool-response.js";
import { mcpOwnerContextId } from "./owner-context.js";
import { peerMayProposePatches, peerOwnsWorktree, peerSensitivePathDenied, peerWorkspaceDenied } from "../peer/workspace-guard.js";
import type { DatabaseHandle } from "../db/client.js";
import { enforceActiveOriginMutationAuthority, resolveLiveConnectorInstanceId } from "../mcp-origin/origin-authority.js";
import { createMcpOriginStore } from "../mcp-origin/origin-store.js";
import { currentMcpRequestContext } from "./request-context.js";

export interface ToolEnvelopeDeps {
  readonly config: ServerConfig;
  readonly db?: DatabaseHandle;
  readonly workspaces: WorkspaceRegistry;
  readonly reviewCheckpoints: ReturnType<typeof createReviewCheckpointManager>;
  readonly workSessions?: ReturnType<typeof createWorkSessionManager>;
  readonly eventStore?: EventStore;
  readonly connectionContext?: ConnectionContext;
  readonly scheduledExecutionPolicyFor?: (workSessionId: string) => import("../work-session-action-guard.js").ScheduledExecutionPolicy | undefined;
}

export interface ObservedSourceSnapshot {
  kind: "git" | "filesystem";
  ref: string;
}

export interface ToolEnvelope {
  trackToolEvent(
    workspaceId: string,
    tool: string,
    input: Record<string, unknown>,
    result: { content: ToolContent[]; isError?: boolean },
    startedAt: number,
    observedSource?: ObservedSourceSnapshot | null,
  ): void;
  /** Returns live observed snapshot, `undefined` when no work session is bound, or `null` when live capture failed (must NOT fall back to historical provenance). */
  resolveObservedSource(workspaceId: string): Promise<ObservedSourceSnapshot | null | undefined>;
  prepareForMutation(workspaceId: string): Promise<void>;
}

export function createToolEnvelope(deps: ToolEnvelopeDeps): ToolEnvelope {
  const { config, db, workspaces, reviewCheckpoints, workSessions, eventStore, connectionContext, scheduledExecutionPolicyFor } = deps;

  function activeWorkspaceWorkSessionId(workspaceId: string): string | undefined {
    if (connectionContext?.workSessionId) return connectionContext.workSessionId;
    if (connectionContext) {
      const scopeKey = connectionContext.mcpSessionId ?? mcpOwnerContextId(connectionContext);
      if (scopeKey) {
        const direct = workspaces.getCurrentWorkSessionId?.(workspaceId, scopeKey);
        if (direct) return direct;
      }
      // After a server restart or client reconnect, an MCP client presenting a
      // verified origin header (`x-kontrol-origin-id` + resume proof / verified
      // connector instance) carries authoritative work-session attribution even
      // before calling start_work_session on the fresh transport (Phase 8 E2E fix).
      if (db) {
        const reqCtx = currentMcpRequestContext();
        const presentedOriginId = reqCtx?.presentedOriginId?.trim()
          || connectionContext.presentedOriginId?.trim()
          || undefined;
        if (presentedOriginId) {
          try {
            const principalId = connectionContext.authenticatedPrincipalId;
            const resumeToken = reqCtx?.presentedOriginResumeToken?.trim()
              || connectionContext.presentedOriginResumeToken?.trim()
              || undefined;
            const connectorInstanceId = resolveLiveConnectorInstanceId({ connectionContext });
            const verified = createMcpOriginStore(db).verifyOriginProof(presentedOriginId, {
              authenticatedPrincipalId: principalId,
              connectorInstanceId,
              originId: presentedOriginId,
              resumeToken,
            });
            if (verified.ok && verified.origin.status === "active" && verified.origin.workspaceSessionId === workspaceId) {
              return verified.origin.workSessionId;
            }
          } catch { /* fail closed to undefined */ }
        }
      }
      return undefined;
    }
    return workspaces.getCurrentWorkSessionId(workspaceId);
  }

  async function resolveObservedSource(workspaceId: string): Promise<ObservedSourceSnapshot | null | undefined> {
    if (!workSessions) return undefined;
    const workSessionId = activeWorkspaceWorkSessionId(workspaceId);
    if (!workSessionId) return undefined;
    try {
      const workspace = workspaces.getWorkspace(workspaceId);
      if (reviewCheckpoints.captureCurrentSnapshot) {
        const snap = await reviewCheckpoints.captureCurrentSnapshot({
          workspaceId,
          root: workspace.root,
        });
        if (snap.kind && snap.ref) return { kind: snap.kind, ref: snap.ref };
      } else {
        const snap = await reviewCheckpoints.reviewChanges({
          workspaceId,
          root: workspace.root,
          since: "workspace_open",
          markReviewed: false,
        });
        const kind = snap.snapshot?.kind ?? snap.snapshotKind;
        const ref = snap.snapshot?.ref ?? snap.snapshotRef;
        if (kind && ref) return { kind, ref };
      }
      return null;
    } catch {
      // Fail closed: live snapshot capture failed; return null so trackToolEvent
      // never silently stamps historical auditSource provenance.
      return null;
    }
  }

  function trackToolEvent(
    workspaceId: string,
    tool: string,
    input: Record<string, unknown>,
    result: { content: ToolContent[]; isError?: boolean },
    startedAt: number,
    observedSource?: ObservedSourceSnapshot | null,
  ): void {
    // P0-01: telemetry depends on a bound work session, not on ACP being
    // enabled — a direct audit created by begin_direct_audit must see its
    // own inspection events even with ACP disabled.
    if (!workSessions || !eventStore) return;
    try {
      // Attribution is part of the execution envelope: prefer the work session
      // bound to THIS MCP connection, falling back to the per-transport active
      // session for non-delegated (direct) tool calls. The shared project record
      // never acts as an attribution fallback.
      const workSessionId = activeWorkspaceWorkSessionId(workspaceId);
      if (!workSessionId) return;

      const session = workSessions.get(workSessionId);
      if (!session) {
        throw new Error("Bound work session does not exist");
      }
      if (session.workspaceSessionId !== workspaceId) {
        throw new Error("Work session does not belong to this workspace");
      }

      // P0.6: durable telemetry is redacted at this single choke point —
      // input JSON, output summaries, and event-log payloads all flow
      // through the shared sanitizer so a command like `env` or
      // `echo "$SOME_SECRET"` cannot persist credentials.
      const redactedInput = redactValue(input) as Record<string, unknown>;
      // Strip any caller-supplied _kontrolSource before stamping the server-owned
      // source identity so clients cannot spoof observation provenance.
      const { _kontrolSource: _ignoredCallerSource, ...cleanRedactedInput } = redactedInput;
      const outputSummary = redactedPreview(contentText(result.content), 2000);
      // P0.6 storage model: shell inputs keep hash + redacted preview only.
      const shellTelemetryInput = tool === toolNames.shell
        ? shellTelemetrySync(String(input.command ?? ""), 160)
        : undefined;
      // Only stamp _kontrolSource when a live observed snapshot was obtained.
      // Never fall back to historical taskContract.auditSource when live
      // snapshot capture was omitted or failed — provenance must fail closed.
      const effectiveSource = observedSource && observedSource.kind && observedSource.ref
        ? observedSource
        : undefined;
      const basePersistedInput = shellTelemetryInput
        ? {
            commandHash: shellTelemetryInput.commandHash,
            commandPreview: shellTelemetryInput.commandPreview,
            commandLength: shellTelemetryInput.commandLength,
            ...(typeof input.exitCode === "number" ? { exitCode: input.exitCode } : {}),
          }
        : cleanRedactedInput;
      const persistedInput = effectiveSource
        ? { ...basePersistedInput, _kontrolSource: { kind: effectiveSource.kind, ref: effectiveSource.ref } }
        : basePersistedInput;

      workSessions.logToolEvent({
        workSessionId,
        workspaceSessionId: workspaceId,
        tool,
        inputJson: JSON.stringify(persistedInput),
        outputSummary,
        path: typeof input.path === "string" ? input.path : undefined,
        success: !result.isError,
        elapsedMs: Math.round(performance.now() - startedAt),
      });

      // Append to the durable event log so subscribers (WebUI watcher) react
      // without polling. The projection (work_session_tool_events) is for
      // query/history; the event log is what drives the UI.
      eventStore.appendEvent({
        type: result.isError ? "agent.tool.failed" : "agent.tool.completed",
        sessionId: workSessionId,
        payload: {
          runId: connectionContext?.runId,
          mcpSessionId: connectionContext?.mcpSessionId,
          mcpSessionLabel: connectionContext?.mcpSessionLabel,
          conversationId: connectionContext?.conversationId,
          tool,
          path: typeof input.path === "string" ? input.path : undefined,
          input: persistedInput,
          outputSummary,
          success: !result.isError,
          elapsedMs: Math.round(performance.now() - startedAt),
        },
      });
    } catch (error) {
      // P1 #25: session tracking is non-critical and must never fail the
      // user's tool call, but persistent audit degradation must be visible.
      recordDegradedAudit("work_session_tool_event", error);
    }
  }

  // Centralized mutation preflight. Every mutation-capable tool (write, edit,
  // apply_patch, bash, exec_command, write_stdin) proves worker binding and
  // checkout lease ownership here, before checkpoint initialization, policy
  // waits, path resolution, or filesystem access.
  // P0.5: readiness is fail-closed. If no usable checkpoint backend could be
  // established, mutation is refused with a distinct error instead of
  // silently proceeding untracked. The only override is the explicit
  // operator escape hatch KONTROL_ALLOW_UNTRACKED_MUTATION (default off) —
  // automatic fallback is never acceptable for a review-safe boundary.
  async function prepareForMutation(workspaceId: string): Promise<void> {
    if (connectionContext?.webuiAutomation === true || connectionContext?.authSource === "webui_reviewer_token") {
      throw new WorkspaceMutationAuthorityError(
        workspaceId,
        "workspace_binding_denied",
        "Forbidden: automated WebUI reviewer/supervisor cannot mutate workspace files or run modifying shell commands. Submit a structured correction plan through Kontrol instead.",
        false,
      );
    }
    const bindingError = assertWorkerWorkspaceBinding(connectionContext, workSessions, workspaceId);
    if (bindingError) {
      throw new WorkspaceMutationAuthorityError(
        workspaceId,
        "workspace_binding_denied",
        bindingError.content[0]?.text ?? "Forbidden: worker is not bound to the requested workspace.",
        false,
      );
    }

    const workspace = workspaces.getWorkspace(workspaceId);
    if (connectionContext?.authenticatedRole === "peer") {
      // M2: peers with workspace:propose_patch may mutate ONLY inside isolated
      // managed worktrees — never the user's live checkout — and their
      // mutations are always checkpoint-tracked and review-bound. Peers are
      // non-reviewers: they can propose, never approve.
      if (!peerMayProposePatches(connectionContext) || workspace.mode !== "worktree" || !workspace.worktree?.managed) {
        throw new WorkspaceMutationAuthorityError(
          workspaceId,
          "workspace_binding_denied",
          "Forbidden: peers may only mutate inside isolated managed worktrees; direct checkout edits are not permitted.",
          false,
        );
      }
      // M2 P0 fix: cross-principal and grant confinement hardening. Ownership
      // is process-local (recorded at open_workspace time); the source-root
      // grant is re-checked so a worktree whose sourceRoot lies outside this
      // peer's granted roots is refused even if it was opened by a principal
      // with wider grants. Messages stay generic — they never echo absolute
      // sourceRoot/root paths.
      const peerPrincipalId = connectionContext.authenticatedPrincipalId;
      if (!peerPrincipalId || !peerOwnsWorktree(workspace.id, peerPrincipalId)) {
        throw new WorkspaceMutationAuthorityError(
          workspaceId,
          "workspace_binding_denied",
          "Forbidden: peers may only mutate worktrees they opened in this session.",
          false,
        );
      }
      const peerSourceRootDenied = peerWorkspaceDenied(connectionContext, workspace.sourceRoot ?? workspace.root);
      if (peerSourceRootDenied) {
        throw new WorkspaceMutationAuthorityError(
          workspaceId,
          "workspace_binding_denied",
          "Forbidden: peer is not granted access to this worktree's source root.",
          false,
        );
      }
      const peerPathDenied = peerSensitivePathDenied(config, workspace.root);
      if (peerPathDenied) {
        throw new WorkspaceMutationAuthorityError(
          workspaceId,
          "workspace_binding_denied",
          "Forbidden: peer access to this workspace path is denied.",
          false,
        );
      }
      // Peer checkpoint gate runs regardless of config.widgets and ignores
      // config.allowUntrackedMutation: peer mutations must remain tracked even
      // when the operator allowed untracked mutation for local clients.
      try {
        await reviewCheckpoints.awaitWorkspaceReady({ workspaceId, root: workspace.root });
      } catch (error) {
        throw new WorkspaceMutationBlockedError(
          workspaceId,
          `Workspace mutation is disabled because the review baseline could not be established: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const snapshotInfo = await reviewCheckpoints.getSnapshotInfo({ workspaceId, root: workspace.root });
      if (!snapshotInfo.available) {
        throw new WorkspaceMutationBlockedError(
          workspaceId,
          `Workspace mutation is disabled because the review baseline could not be established: ${snapshotInfo.diagnostic ?? "no usable checkpoint backend"}`,
          snapshotInfo.checkpointError,
        );
      }
      return;
    }
    if (connectionContext?.authenticatedRole === "worker") {
      const scheduledPolicy = scheduledExecutionPolicyFor?.(connectionContext.workSessionId ?? "");
      const stagedWrite = scheduledPolicy?.executionMode === "bounded_file_write"
        && scheduledPolicy.workspaceAccess === "staged_write"
        && scheduledPolicy.mutate === true;
      if (stagedWrite) {
        // Scheduled staged writes are publisher-authoritative. They deliberately
        // hold no checkout mutation lease and must bypass checkout-lease preflight.
        return;
      }
      const lease = workSessions?.getActiveWorkspaceLease(workspace.root);
      if (
        !connectionContext.workSessionId ||
        !connectionContext.workspaceLeaseNonce ||
        !lease ||
        lease.workSessionId !== connectionContext.workSessionId ||
        lease.workspaceSessionId !== workspaceId ||
        lease.leaseKind !== "modify" ||
        lease.leaseNonce !== connectionContext.workspaceLeaseNonce
      ) {
        throw new WorkspaceMutationAuthorityError(
          workspaceId,
          "workspace_lease_lost",
          "Workspace mutation refused because this worker no longer holds the current checkout lease.",
          false,
        );
      }
    } else {
      const lease = workSessions?.getActiveWorkspaceLease(workspace.root);
      if (lease) {
        throw new WorkspaceMutationAuthorityError(
          workspaceId,
          "workspace_lease_conflict",
          "Workspace mutation refused because a delegated work session currently holds the checkout lease.",
          true,
        );
      }
      // Item D: Enforce active MCP submitting-origin authority and editing lease
      // so a transferred/revoked Origin A cannot mutate workspace files or run
      // commands after handoff, and revisions require an unexpired editing lease.
      const originMutation = enforceActiveOriginMutationAuthority({
        db,
        workSessions,
        connectionContext,
        workspaceId,
        activeWorkSessionId: activeWorkspaceWorkSessionId(workspaceId),
      });
      if (!originMutation.ok) {
        throw new WorkspaceMutationAuthorityError(
          workspaceId,
          originMutation.code === "origin_editing_lease_required" ? "workspace_lease_lost" : "workspace_binding_denied",
          `${originMutation.code}: ${originMutation.message}`,
          false,
        );
      }
    }

    // Lease and worker authority do not depend on the review widget setting.
    // Widgets only control whether the additional checkpoint-readiness gate is
    // enabled for this workspace.
    if (!config.widgets || config.widgets === "off") return;
    try {
      await reviewCheckpoints.awaitWorkspaceReady({ workspaceId, root: workspace.root });
    } catch (error) {
      if (config.allowUntrackedMutation === true) {
        logEvent(config.logging, "warn", "checkpoint_ready_barrier_failed_untracked_allowed", {
          workspaceId,
          detail: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      throw new WorkspaceMutationBlockedError(
        workspaceId,
        `Workspace mutation is disabled because the review baseline could not be established: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const snapshotInfo = await reviewCheckpoints.getSnapshotInfo({ workspaceId, root: workspace.root });
    if (snapshotInfo.available) return;
    if (config.allowUntrackedMutation === true) {
      logEvent(config.logging, "warn", "checkpoint_backend_unavailable_untracked_allowed", {
        workspaceId,
        detail: snapshotInfo.diagnostic ?? "checkpoint backend unavailable",
      });
      return;
    }
    throw new WorkspaceMutationBlockedError(
      workspaceId,
      `Workspace mutation is disabled because the review baseline could not be established: ${snapshotInfo.diagnostic ?? "no usable checkpoint backend"}`,
      snapshotInfo.checkpointError,
    );
  }

  return { trackToolEvent, resolveObservedSource, prepareForMutation };
}
