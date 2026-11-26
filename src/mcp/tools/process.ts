/**
 * Process tools (exec_command / write_stdin / poll_process). Extracted
 * from src/mcp/workspace-server.ts (P1.3).
 */
import * as z from "zod/v4";
import { brandWorkSessionId, brandWorkspaceId } from "../../branded.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ServerConfig } from "../../config.js";
import type { PolicyEngine } from "../../policy.js";
import type { PolicyEnforcer } from "../../policy-enforcement.js";
import type { ProcessSessionManager } from "../../process-sessions.js";
import type { createWorkSessionManager } from "../../work-sessions.js";
import type { WorkspaceRegistry } from "../../workspaces.js";
import { approvalResumeIdSchema, clientMutationIdSchema, SHELL_TOOL_ANNOTATIONS } from "../tool-schemas.js";
import { toolWidgetDescriptorMeta } from "../tool-context.js";
import { canonicalPolicyPath, enforceToolPolicy, policyFailureResponse } from "../tool-policy.js";
import { logToolCall } from "../tool-logging.js";
import { runMutationBarrier } from "../mutation-barrier.js";
import {
  assertWorkerWorkspaceBinding,
  processOutputSchema,
  processToolResponse,
} from "../process-tool-response.js";
import { processSessionOwnerId } from "../connection-context.js";
import type { ConnectionContext } from "../connection-context.js";
import type { createReviewCheckpointManager } from "../../review-checkpoints.js";
import { createAgentPtyReviewCredential } from "../../agent-pty-review-credential.js";

/**
 * Shared process launch/interact surface (exec_command / write_stdin).
 * Registered in every tool mode so non-Codex hosts get the same TTY,
 * timeout, idempotency, and policy enforcement as Codex hosts. Enforcement
 * stays in one implementation: the checkpoint barrier, the canonical "bash"
 * policy rule, and ProcessSessionManager ownership checks below.
 */
export function registerProcessControlTools(
  server: McpServer,
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  processSessions: ProcessSessionManager,
  workSessions?: ReturnType<typeof createWorkSessionManager>,
  policyEnforcer?: PolicyEnforcer,
  policyEngine?: PolicyEngine,
  connectionContext?: ConnectionContext,
  prepareForMutation?: (workspaceId: string) => Promise<void>,
  scheduledExecutionPolicyFor?: (workSessionId: string) => import("../../work-session-action-guard.js").ScheduledExecutionPolicy | undefined,
  reviewCheckpoints?: ReturnType<typeof createReviewCheckpointManager>,
): void {
  const scheduledExecutionPolicy = (workSessionId: string | undefined) =>
    workSessionId && scheduledExecutionPolicyFor ? scheduledExecutionPolicyFor(workSessionId) : undefined;
  registerAppTool(
    server,
    "exec_command",
    {
      title: "Execute command",
      description:
        "Run a command inside an open workspace. Returns its result when it exits during the bounded yield window, otherwise returns a sessionId for poll_process; use write_stdin only when the process needs input. Use this for file inspection, tests, builds, package scripts, and long-running processes. Call open_workspace first and pass workspaceId.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        cmd: z.string().min(1).describe("Shell command to execute."),
        approvalResumeId: approvalResumeIdSchema,
        clientMutationId: clientMutationIdSchema,
        // K-151-006: recorded with the process so later generation-crossing
        // control can be denied at the canonical resolver.
        assignmentId: z.string().min(1).optional(),
        executionGeneration: z.number().int().positive().optional(),
        tty: z
          .boolean()
          .optional()
          .describe("Allocate a pseudo-terminal for interactive commands. Defaults to false."),
        agentPty: z.boolean().optional().describe("Bind this interactive PTY to the authenticated worker run for durable observation after reconnect or restart. Requires an authenticated worker connection and tty=true."),
        columns: z.number().int().min(1).max(1_000).optional().describe("Initial PTY width. Defaults to 80."),
        rows: z.number().int().min(1).max(1_000).optional().describe("Initial PTY height. Defaults to 24."),
        workingDirectory: z
          .string()
          .optional()
          .describe("Working directory relative to the workspace root. Defaults to the workspace root."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .optional()
          .describe("Milliseconds to wait before returning a running session. Defaults to 10000."),
        maxOutputTokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe("Approximate output token budget. Defaults to 10000."),
      },
      outputSchema: processOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, cmd, approvalResumeId, clientMutationId, tty, agentPty, columns, rows, workingDirectory, yieldTimeMs, maxOutputTokens, assignmentId, executionGeneration }) => {
      const startedAt = performance.now();
      const blocked = await runMutationBarrier(prepareForMutation, workspaceId, "exec_command");
      if (blocked) return blocked;
      const workspace = workspaces.getWorkspace(workspaceId);
      const bindingErr = assertWorkerWorkspaceBinding(connectionContext, workSessions, workspaceId);
      if (bindingErr) return bindingErr;
      if (agentPty && (connectionContext?.authenticatedRole !== "worker" || !tty
        || !connectionContext.workSessionId || !connectionContext.workspaceSessionId
        || !connectionContext.runId || !connectionContext.authenticatedPrincipalId || !config.acpAgentSecret)) {
        return {
          content: [{ type: "text" as const, text: "agentPty requires tty=true and a signed worker connection with a bound work session, run, workspace session, principal, and worker signing key." }],
          isError: true,
        };
      }
      const cwd = workspaces.resolveWorkingDirectory(workspace, workingDirectory);
      const policyPath = canonicalPolicyPath(workspace.root, workingDirectory, cwd);

      // Policy enforcement (P0 #3): Codex exec_command is a run_commands action
      // and must be gated exactly like the ordinary `bash` tool.
      if (policyEnforcer && policyEngine) {
        const approved = await enforceToolPolicy(
          workSessions,
          policyEnforcer,
          brandWorkspaceId(workspaceId),
          connectionContext?.workSessionId ? brandWorkSessionId(connectionContext.workSessionId) : undefined,
          connectionContext?.runId,
          // P0 #1: canonical policy name — exec_command is gated as "bash".
          "bash",
          policyPath,
          cmd,
          undefined,
          approvalResumeId,
          { cmd, workingDirectory, tty, agentPty, columns, rows, yieldTimeMs, maxOutputTokens, clientMutationId },
          scheduledExecutionPolicy(connectionContext?.workSessionId),
        );
        if (!approved.allowed) {
          return policyFailureResponse(approved, `Tool "exec_command" denied by policy. Command: ${cmd}`, {
            tool: "exec_command",
            workspaceId,
            path: typeof policyPath === "string" ? policyPath : policyPath?.relativePath,
            command: cmd,
          });
        }
      }

      const mutationIntentId = await reviewCheckpoints?.beginMutationIntent({
        workspaceId,
        root: workspace.root,
        workSessionId: connectionContext?.workSessionId,
        paths: [],
      });
      let response: Awaited<ReturnType<typeof processToolResponse>>;
      try {
        response = await (async () => {
          const snapshot = await processSessions.start({
          workspaceId,
          ownerId: processSessionOwnerId(connectionContext),
          workSessionId: connectionContext?.workSessionId,
          principalId: connectionContext?.authenticatedPrincipalId,
          ...(typeof assignmentId === "string" && assignmentId ? { assignmentId } : {}),
          ...(typeof executionGeneration === "number" && Number.isSafeInteger(executionGeneration) ? { executionGeneration } : {}),
          ...(agentPty ? {
            agentPtyBinding: {
              workspaceSessionId: connectionContext!.workspaceSessionId!,
              runId: connectionContext!.runId!,
              ownerPrincipalId: connectionContext!.authenticatedPrincipalId!,
              createReviewCredential: (binding) => createAgentPtyReviewCredential({
                stateDir: config.stateDir,
                host: config.host,
                port: config.port,
                secret: config.acpAgentSecret!,
                binding,
                workspaceLeaseNonce: connectionContext!.workspaceLeaseNonce,
              }),
            },
          } : {}),
          command: cmd,
          cwd,
          tty,
          columns,
          rows,
          yieldTimeMs,
          maxOutputTokens,
          clientMutationId,
        });
          return processToolResponse("exec_command", workspaceId, snapshot, {
            command: cmd,
            workingDirectory: workingDirectory ?? ".",
            running: snapshot.running,
            exitCode: snapshot.exitCode,
            wallTimeMs: snapshot.wallTimeMs,
            startedAtEpochMs: snapshot.startedAtEpochMs,
          });
        })();
      } finally {
        if (mutationIntentId) {
          await reviewCheckpoints?.resolveMutationIntent({ workspaceId, operationId: mutationIntentId, outcome: "unknown" });
        }
      }

      logToolCall(config, {
        tool: "exec_command",
        workspaceId,
        workingDirectory: workingDirectory ?? ".",
        command: cmd,
        commandLength: cmd.length,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return response;
    },
  );

  registerAppTool(
    server,
    "write_stdin",
    {
      title: "Write to process",
      description:
        "Poll or write characters to a process returned by exec_command. Omit chars or pass an empty string to poll. Pass \\u0003 to send Ctrl-C. Supplying columns/rows resizes the PTY and requires the same process-control authorization as writing input; a poll with no input and no resize is read-only.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier used to start the process."),
        sessionId: z.string().describe("Opaque process session identifier returned by exec_command."),
        chars: z.string().optional().describe("Characters to write. Omit or pass an empty string to poll."),
        approvalResumeId: approvalResumeIdSchema,
        columns: z.number().int().min(1).max(1_000).optional().describe("Resize a PTY to this width."),
        rows: z.number().int().min(1).max(1_000).optional().describe("Resize a PTY to this height."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .optional()
          .describe("Milliseconds to wait for process output or completion. Defaults to 10000."),
        maxOutputTokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe("Approximate output token budget. Defaults to 10000."),
      },
      outputSchema: processOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, sessionId, chars, approvalResumeId, columns, rows, yieldTimeMs, maxOutputTokens }) => {
      const startedAt = performance.now();
      const hasInput = Boolean(chars && chars.length > 0);
      const hasResize = columns !== undefined || rows !== undefined;
      // Writing input to a process can mutate the workspace via that process;
      // gate it behind the baseline like exec_command. A resize cannot touch
      // the workspace, but it is still an interactive control operation and
      // needs its own policy authorization below. A poll with no input and
      // no resize stays a fast read/wait operation.
      if (hasInput) {
        const blocked = await runMutationBarrier(prepareForMutation, workspaceId, "write_stdin");
        if (blocked) return blocked;
      }
      workspaces.getWorkspace(workspaceId);
      const bindingErr = assertWorkerWorkspaceBinding(connectionContext, workSessions, workspaceId);
      if (bindingErr) return bindingErr;

      // Policy enforcement (P0 #3): writing NONEMPTY input to a process is a
      // run_commands action and must be gated. Resizing a PTY is a separate
      // interactive control operation with its own authorization: a
      // resize-only call carries no input but still steers the session, so it
      // is gated too. A poll with no input and no resize cannot alter process
      // state, so it stays a read/wait operation and is not gated.
      if ((hasInput || hasResize) && policyEnforcer && policyEngine) {
        const approved = await enforceToolPolicy(
          workSessions,
          policyEnforcer,
          brandWorkspaceId(workspaceId),
          connectionContext?.workSessionId ? brandWorkSessionId(connectionContext.workSessionId) : undefined,
          connectionContext?.runId,
          // P0 #1: a mutating write_stdin is a run_commands action. Pass the
          // CANONICAL policy name ("bash") so it is gated by exactly the same
          // rule as exec_command and the bash tool — never an alias.
          "bash",
          undefined,
          chars,
          undefined,
          approvalResumeId,
          { sessionId, chars, columns, rows, yieldTimeMs, maxOutputTokens },
          scheduledExecutionPolicy(connectionContext?.workSessionId),
        );
        if (!approved.allowed) {
          return policyFailureResponse(approved, `Tool "write_stdin" denied by policy: cannot ${hasInput ? "send input to" : "resize"} a gated process.`, {
            tool: "write_stdin",
            workspaceId,
            command: chars,
          });
        }
      }

      const mutationIntentId = hasInput
        ? await reviewCheckpoints?.beginMutationIntent({
          workspaceId,
          root: workspaces.getWorkspace(workspaceId).root,
          workSessionId: connectionContext?.workSessionId,
          paths: [],
        })
        : undefined;
      let snapshot;
      try {
        snapshot = await processSessions.write({
        workspaceId,
        sessionId,
        ownerId: processSessionOwnerId(connectionContext),
        workSessionId: connectionContext?.workSessionId,
        chars,
        columns,
        rows,
        yieldTimeMs,
        maxOutputTokens,
        });
      } finally {
        if (mutationIntentId) {
          await reviewCheckpoints?.resolveMutationIntent({ workspaceId, operationId: mutationIntentId, outcome: "unknown" });
        }
      }

      logToolCall(config, {
        tool: "write_stdin",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return processToolResponse("write_stdin", workspaceId, snapshot, {
        sessionId,
        charactersWritten: chars?.length ?? 0,
        running: snapshot.running,
        exitCode: snapshot.exitCode,
        wallTimeMs: snapshot.wallTimeMs,
        startedAtEpochMs: snapshot.startedAtEpochMs,
      });
    },
  );
}

/**
 * Minimal/full mode process polling. It deliberately has no input-writing
 * path, so callers can recover a detached `bash` process without reopening a
 * command-sized HTTP request.
 */
/**
 * Compatibility alias: Codex-mode registration is now the shared
 * cross-mode process control surface. Prefer registerProcessControlTools.
 */
export const registerCodexProcessTools = registerProcessControlTools;

export function registerProcessPollingTool(
  server: McpServer,
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  processSessions: ProcessSessionManager,
  workSessions?: ReturnType<typeof createWorkSessionManager>,
  connectionContext?: ConnectionContext,
): void {
  registerAppTool(
    server,
    "poll_process",
    {
      title: "Poll process",
      description:
        "Retrieve output and completion state for a process returned by bash. This tool never writes process input "
        + "and never consumes output: pass afterCursor (the outputCursor from your previous poll) to read only new "
        + "output; a retried identical poll at the same cursor returns the same output until retention evicts it "
        + "(oldestAvailableCursor reports eviction). Omitting afterCursor advances the session's shared read pointer. "
        + "After a transport reconnect, provide the recoveryCapability returned by bash to reattach for output polling only.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier used to start the process."),
        sessionId: z.string().describe("Opaque process session identifier returned by bash."),
        recoveryCapability: z.string().min(40).max(200).optional().describe("Expiring output-only capability returned by bash for same-principal transport reattachment."),
        afterCursor: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            "Read output strictly after this cursor without advancing the shared read pointer. "
            + "Pass the outputCursor from your previous poll; a retry at the same cursor is idempotent.",
          ),
        yieldTimeMs: z.number().int().min(0).max(30_000).optional().describe("Milliseconds to wait for output or completion. Defaults to 5000."),
        maxOutputTokens: z.number().int().positive().max(100_000).optional().describe("Approximate output token budget. Defaults to 10000."),
      },
      outputSchema: processOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "process_poll"),
      // Idempotent ONLY on the cursor path: the same afterCursor re-read is
      // retry-safe. A no-cursor poll advances the shared read pointer, so it
      // is a read-once operation, not an idempotent one.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ workspaceId, sessionId, recoveryCapability, afterCursor, yieldTimeMs, maxOutputTokens }) => {
      workspaces.getWorkspace(workspaceId);
      const bindingErr = assertWorkerWorkspaceBinding(connectionContext, workSessions, workspaceId);
      if (bindingErr) return bindingErr;
      const snapshot = await processSessions.write({
        workspaceId,
        sessionId,
        ownerId: processSessionOwnerId(connectionContext),
        workSessionId: connectionContext?.workSessionId,
        principalId: connectionContext?.authenticatedPrincipalId,
        recoveryCapability,
        afterCursor,
        yieldTimeMs,
        maxOutputTokens,
      });
      return processToolResponse("poll_process", workspaceId, snapshot, {
        sessionId,
        running: snapshot.running,
        exitCode: snapshot.exitCode,
        wallTimeMs: snapshot.wallTimeMs,
        startedAtEpochMs: snapshot.startedAtEpochMs,
        outputCursor: snapshot.outputCursor,
        oldestAvailableCursor: snapshot.oldestAvailableCursor,
        outputTruncated: snapshot.outputTruncated,
      });
    },
  );
}
