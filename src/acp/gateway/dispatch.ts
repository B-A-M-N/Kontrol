import { isTerminalWorkSessionStatus } from "../../work-sessions/types.js";
/**
 * Full-lifecycle remote ACP agent invocation (`callRemoteAgent`).
 */
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  initialReportDeliveryFields,
  serializeFinalAcpResult,
} from "../../acp-registry.js";
import { createBoundedFileWriteGrant } from "../../bounded-file-write.mjs";
import { createReadOnlyExecutionGrant } from "../../read-only-execution.mjs";
import {
  canonicalizeExecutionIdentity,
  compareWorkerExecutionAffinity,
  parseExecutionIdentityJson,
  serializeRequiredAffinityForWire,
  validateLoopExecutionAffinity,
  type RequiredWorkerExecutionAffinity,
} from "../../review-thread/worker-execution-identity.js";
import { requiresReviewerApproval } from "../../work-sessions/types.js";
import { cancelRemoteRunById, type AgentCallResult, type GatewayConfig } from "./cancellation.js";
import { AcpDispatchError, getAcpTimeout } from "./endpoint-policy.js";
import { dispatchToPeer } from "./peer-client.js";

const AGENT_SUBMIT_TIMEOUT_MS = 5 * 60 * 1000;
const NON_RESUMABLE_RUN_STATUSES = new Set(["cancelling", "approved", "rejected", "cancelled", "failed", "failed_protocol"]);


async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function callRemoteAgent(
  config: GatewayConfig,
  params: {
    agentUrl: string;
    agentName: string;
    agentId?: string;
    task: string;
    webhookUrl?: string;
    workspaceSessionId?: string;
    workSessionId?: string;
    mode?: "sync" | "async";
    fireAndForget?: boolean;
    existingRunId?: string;
    continuationId?: string;
    requiredExecutionAffinity?: RequiredWorkerExecutionAffinity;
    requireLoopExecutionAffinity?: boolean;
    contextTransfer?: { id: string; sha256: string; packet: Record<string, unknown>; fresh: boolean };
    workspaceLeaseNonce?: string;
    workspaceLeaseExpiresAt?: string;
    dispatchIdempotencyKey?: string;
    onAcpAttemptAllocated?: (identity: {
      runId: string;
      attemptNumber: number;
      dispatchIdempotencyKey: string;
    }) => void;
    scheduledExecutionPolicy?: {
      executionMode?: string;
      workspaceAccess?: string;
      mutate?: boolean;
      allowedTools?: string[];
      allowedOutputs?: Array<Record<string, unknown>>;
      executionGrantTtlMs?: number;
      maxRuntimeMs?: number;
    };
  },
): Promise<AgentCallResult> {
  const dispatchIdempotencyKey = params.dispatchIdempotencyKey ?? `disp_${randomUUID()}`;
  let run: ReturnType<GatewayConfig["agentRegistry"]["createRun"]>;
  let attemptNumber = 1;
  let expectedDispatchStatus = "created";
  let previousRunSnapshot: {
    status: string;
    attemptNumber: number;
    finishedAt?: string | null;
    errorMessage?: string | null;
  } | undefined;
  if (params.existingRunId) {
    const existing = config.agentRegistry.getRun(params.existingRunId);
    if (!existing) {
      throw new Error(`No logical run for continuation: ${params.existingRunId}`);
    }
    if (NON_RESUMABLE_RUN_STATUSES.has(existing.status)) {
      throw new Error(`Cannot resume non-resumable run ${existing.runId}: ${existing.status}`);
    }
    run = existing;
    previousRunSnapshot = {
      status: existing.status,
      attemptNumber: existing.attemptNumber ?? 1,
      finishedAt: existing.finishedAt,
      errorMessage: existing.errorMessage,
    };
    const priorAttempt = params.dispatchIdempotencyKey
      ? config.agentRegistry.getDispatchAttemptByIdempotencyKey(params.dispatchIdempotencyKey)
      : undefined;
    if (priorAttempt && (priorAttempt.runId !== existing.runId || priorAttempt.agentId !== (params.agentId ?? existing.agentId))) {
      throw new Error("ACP dispatch idempotency key is already bound to a different execution identity.");
    }
    attemptNumber = priorAttempt?.attemptNumber ?? (existing.attemptNumber ?? 1) + 1;
    expectedDispatchStatus = "resuming";
    config.agentRegistry.updateRun(run.runId, {
      attemptNumber,
      status: "resuming",
      outputPreview: "",
      outputJson: "",
      errorMessage: undefined,
      finishedAt: undefined,
    });
  } else {
    const prior = config.agentRegistry.getRunByDispatchIdempotencyKey(dispatchIdempotencyKey);
    run = prior ?? config.agentRegistry.createRun({
      agentName: params.agentName,
      agentId: params.agentId,
      workspaceSessionId: params.workspaceSessionId,
      workSessionId: params.workSessionId,
      inputTask: params.task,
      inputPreview: params.task.slice(0, 500),
      webhookUrl: params.webhookUrl,
      scheduledExecutionMode: params.scheduledExecutionPolicy?.executionMode === "read_only_audit"
        ? "read_only_audit"
        : params.scheduledExecutionPolicy?.executionMode,
      status: "created",
    });
    if (run.agentId !== params.agentId || run.workSessionId !== params.workSessionId) {
      throw new Error("ACP dispatch idempotency key is already bound to a different agent or work session.");
    }
    expectedDispatchStatus = run.status;
    attemptNumber = run.attemptNumber ?? 1;
  }
  if (params.scheduledExecutionPolicy?.executionMode === "read_only_audit"
    && run.scheduledExecutionMode !== "read_only_audit") {
    config.agentRegistry.updateRun(run.runId, { scheduledExecutionMode: "read_only_audit" });
    run.scheduledExecutionMode = "read_only_audit";
  }
  if (params.scheduledExecutionPolicy?.executionMode === "bounded_file_write"
    && run.scheduledExecutionMode !== "bounded_file_write") {
    config.agentRegistry.updateRun(run.runId, { scheduledExecutionMode: "bounded_file_write" });
    run.scheduledExecutionMode = "bounded_file_write";
  }
  config.agentRegistry.beginDispatchAttempt({
    key: dispatchIdempotencyKey,
    runId: run.runId,
    agentId: params.agentId ?? run.agentId,
    attemptNumber,
  });

  const started = Date.now();
  let requestState: "not_sent" | "in_flight" | "accepted" = "not_sent";
  try {
    if (params.scheduledExecutionPolicy?.executionMode === "bounded_file_write" && (!params.workSessionId || !params.onAcpAttemptAllocated)) {
      throw new Error("bounded_file_write_attempt_binding_unavailable");
    }
    if (params.onAcpAttemptAllocated) {
      params.onAcpAttemptAllocated({
        runId: run.runId,
        attemptNumber,
        dispatchIdempotencyKey,
      });
    }
    const workspace = params.workspaceSessionId
      ? config.workspaces.getWorkspace(params.workspaceSessionId)
      : undefined;

    const body: Record<string, unknown> = {
      agent_name: params.agentName,
      mode: params.mode ?? "sync",
      input: [
        {
          role: "user",
          parts: [{ content_type: "text/plain", content: params.task }],
        },
      ],
      workspace_session_id: params.workspaceSessionId,
      workspace_root: workspace?.root,
      session_id: params.workSessionId,
      parent_run_id: run.runId,
      agent_id: params.agentId ?? run.agentId,
      continuation_id: params.continuationId,
      ...(params.requiredExecutionAffinity
        ? { required_execution_affinity: serializeRequiredAffinityForWire(params.requiredExecutionAffinity) }
        : {}),
      ...(params.contextTransfer ? { context_transfer: params.contextTransfer } : {}),
      attempt_number: attemptNumber,
      workspace_lease_nonce: params.workspaceLeaseNonce,
      workspace_lease_expires_at: params.workspaceLeaseExpiresAt,
      dispatch_idempotency_key: dispatchIdempotencyKey,
      scheduled_execution_policy: params.scheduledExecutionPolicy,
    };

    if (params.scheduledExecutionPolicy?.executionMode === "read_only_audit") {
      if (
        params.scheduledExecutionPolicy.workspaceAccess !== "read_only"
        || params.scheduledExecutionPolicy.mutate !== false
        || !params.workSessionId
        || !params.workspaceSessionId
        || !(params.agentId ?? run.agentId)
        || !config.adapterSecret
        || !workspace
      ) {
        throw new Error("read_only_grant_claims_invalid");
      }
      const canonicalWorkspaceRoot = realpathSync(workspace.root);
      body.workspace_root = canonicalWorkspaceRoot;
      body.read_only_execution_grant = createReadOnlyExecutionGrant({
        workSessionId: params.workSessionId,
        workspaceSessionId: params.workspaceSessionId,
        workspaceRoot: canonicalWorkspaceRoot,
        agentId: params.agentId ?? run.agentId!,
        runId: run.runId,
        attemptNumber,
        dispatchIdempotencyKey,
        networkPolicy: config.readOnlyExecutionNetworkPolicy ?? "disabled",
        ttlMs: params.scheduledExecutionPolicy.executionGrantTtlMs,
      }, config.adapterSecret);
    }

    if (params.scheduledExecutionPolicy?.executionMode === "bounded_file_write") {
      if (
        params.scheduledExecutionPolicy.workspaceAccess !== "staged_write"
        || params.scheduledExecutionPolicy.mutate !== true
        || !params.scheduledExecutionPolicy.allowedOutputs?.length
        || !params.workSessionId
        || !params.workspaceSessionId
        || !(params.agentId ?? run.agentId)
        || !config.adapterSecret
        || !workspace
      ) {
        throw new Error("bounded_file_write_grant_claims_invalid");
      }
      const canonicalWorkspaceRoot = realpathSync(workspace.root);
      body.workspace_root = canonicalWorkspaceRoot;
      body.bounded_file_write_grant = createBoundedFileWriteGrant({
        workSessionId: params.workSessionId,
        workspaceSessionId: params.workspaceSessionId,
        workspaceRoot: canonicalWorkspaceRoot,
        agentId: params.agentId ?? run.agentId!,
        runId: run.runId,
        attemptNumber,
        dispatchIdempotencyKey,
        allowedOutputs: params.scheduledExecutionPolicy.allowedOutputs,
        networkPolicy: config.readOnlyExecutionNetworkPolicy ?? "disabled",
        ttlMs: params.scheduledExecutionPolicy.executionGrantTtlMs,
      }, config.adapterSecret);
      body.execution_network_policy = config.readOnlyExecutionNetworkPolicy ?? "disabled";
    }

    if (params.webhookUrl) {
      body.webhook_url = params.webhookUrl;
    }

    const useAsync = params.mode === "async";
    requestState = "in_flight";
    const dispatched = await dispatchToPeer({
      agentUrl: params.agentUrl,
      adapterSecret: config.adapterSecret,
      body,
      timeoutMs: getAcpTimeout(),
      expectedAgentId: params.agentId,
    });
    requestState = "accepted";

    const result = dispatched.body as {
      run_id?: string;
      remote_run_id?: string;
      status?: string;
      output?: Array<{ parts?: Array<{ content?: string }> }>;
      error?: { message?: string };
    };

    const remoteRunId = result.remote_run_id ?? result.run_id;
    if (!remoteRunId) {
      throw new AcpDispatchError("ACP peer acceptance did not include an adapter run ID.", "uncertain", dispatched.status);
    }
    const acceptanceIdentity = dispatched.executionIdentityJson && dispatched.executionIdentitySha256
      ? {
          identity: parseExecutionIdentityJson(dispatched.executionIdentityJson),
          identityJson: dispatched.executionIdentityJson,
          identitySha256: dispatched.executionIdentitySha256,
          source: "peer_acceptance" as const,
        }
      : (() => {
          const snap = canonicalizeExecutionIdentity(
            config.agentRegistry.getAgentAdapterMetadata?.(params.agentId),
            params.agentId,
          );
          return snap ? { ...snap, source: "registry_snapshot" as const } : undefined;
        })();

    // Post-acceptance safety backstop: if a required loop execution affinity was
    // specified, verify the peer's returned identity matches BEFORE accepting.
    if (params.requiredExecutionAffinity) {
      const cmp = compareWorkerExecutionAffinity(params.requiredExecutionAffinity, acceptanceIdentity?.identity);
      if (!cmp.ok) {
        config.agentRegistry.updateDispatchAttempt(dispatchIdempotencyKey, {
          status: "failed",
          remoteRunId,
          executionIdentityJson: acceptanceIdentity?.identityJson,
          executionIdentitySha256: acceptanceIdentity?.identitySha256,
          executionIdentitySource: acceptanceIdentity?.source,
        });
        if (params.workSessionId) {
          config.eventStore?.appendEvent({
            type: "worker.execution_affinity_mismatch",
            sessionId: params.workSessionId,
            payload: {
              runId: run.runId,
              attemptNumber,
              dispatchIdempotencyKey,
              remoteRunId,
              requiredAffinitySha256: params.requiredExecutionAffinity.affinitySha256,
              reason: cmp.reason,
              mismatches: cmp.mismatches,
            },
          });
        }
        try {
          await cancelRemoteRunById(params.agentUrl, config.adapterSecret, remoteRunId);
        } catch { /* best-effort cancel of mismatched attempt */ }
        if (previousRunSnapshot) {
          config.agentRegistry.updateRun(run.runId, {
            status: previousRunSnapshot.status,
            attemptNumber: previousRunSnapshot.attemptNumber,
            finishedAt: previousRunSnapshot.finishedAt ?? undefined,
            errorMessage: cmp.reason,
          });
        } else {
          config.agentRegistry.updateRun(run.runId, {
            status: "failed",
            errorMessage: cmp.reason,
            finishedAt: new Date().toISOString(),
          });
        }
        return {
          runId: run.runId,
          remoteRunId,
          attemptNumber,
          agentName: params.agentName,
          status: "failed",
          output: "",
          error: `Worker execution affinity mismatch: ${cmp.reason}`,
          workSessionId: params.workSessionId,
        };
      }
    }

    // Establish durable work-session execution affinity on the first accepted
    // dispatch of a session when the adapter attests an execution identity (or
    // when strict loop affinity is explicitly required).
    if (!params.existingRunId && !params.continuationId && params.workSessionId) {
      const ws = config.workSessions.get(params.workSessionId);
      const isReviewedSession = Boolean(ws && requiresReviewerApproval(ws.completionPolicy));
      const loopCheck = validateLoopExecutionAffinity(acceptanceIdentity?.identity, acceptanceIdentity?.source);
      if (loopCheck.ok && acceptanceIdentity?.identity) {
        const bindRes = config.workSessions.bindInitialExecutionAffinity?.({
          workSessionId: params.workSessionId,
          identity: acceptanceIdentity.identity,
          sourceRunId: run.runId,
          sourceAttemptNumber: attemptNumber,
          sourceDispatchIdempotencyKey: dispatchIdempotencyKey,
        });
        if (bindRes && !bindRes.ok) {
          config.agentRegistry.updateDispatchAttempt(dispatchIdempotencyKey, { status: "failed", remoteRunId });
          config.agentRegistry.updateRun(run.runId, {
            status: "failed",
            errorMessage: bindRes.reason,
            finishedAt: new Date().toISOString(),
          });
          return {
            runId: run.runId,
            remoteRunId,
            attemptNumber,
            agentName: params.agentName,
            status: "failed",
            output: "",
            error: bindRes.reason,
            workSessionId: params.workSessionId,
          };
        }
      } else if (
        params.requireLoopExecutionAffinity
        || (isReviewedSession && acceptanceIdentity?.source === "peer_acceptance")
      ) {
        const reason = loopCheck.ok ? "Failed to bind initial execution affinity." : loopCheck.reason;
        config.agentRegistry.updateDispatchAttempt(dispatchIdempotencyKey, { status: "failed", remoteRunId });
        config.agentRegistry.updateRun(run.runId, {
          status: "failed",
          errorMessage: reason,
          finishedAt: new Date().toISOString(),
        });
        try {
          await cancelRemoteRunById(params.agentUrl, config.adapterSecret, remoteRunId);
        } catch { /* best-effort cancel */ }
        return {
          runId: run.runId,
          remoteRunId,
          attemptNumber,
          agentName: params.agentName,
          status: "failed",
          output: "",
          error: reason,
          workSessionId: params.workSessionId,
        };
      }
    }
    const effectiveAgentId = params.agentId ?? run.agentId;
    const acceptedDispatchIdentity = {
      runId: run.runId,
      attemptNumber,
      dispatchIdempotencyKey,
      agentId: effectiveAgentId ?? params.agentName,
      remoteRunId,
      ...(acceptanceIdentity?.identitySha256 ? { executionIdentitySha256: acceptanceIdentity.identitySha256 } : {}),
    };
    const acceptedProvenanceFields = {
      dispatchIdempotencyKey,
      ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
      ...(acceptanceIdentity?.identitySha256 ? { executionIdentitySha256: acceptanceIdentity.identitySha256 } : {}),
      acceptedDispatchIdentity,
    };
    config.agentRegistry.updateDispatchAttempt(dispatchIdempotencyKey, {
      status: "accepted",
      remoteRunId,
      attachCancellingRun: true,
      executionIdentityJson: acceptanceIdentity?.identityJson,
      executionIdentitySha256: acceptanceIdentity?.identitySha256,
      executionIdentitySource: acceptanceIdentity?.source,
    });
    const errorMessage = result.error?.message;
    const atAcceptance = config.agentRegistry.getRun(run.runId);
    const sessionAtAcceptance = params.workSessionId ? config.workSessions.get(params.workSessionId) : undefined;
    const cancellingAtAcceptance = atAcceptance?.status === "cancelling" || atAcceptance?.status === "cancelled"
      || sessionAtAcceptance?.status === "cancelling" || sessionAtAcceptance?.status === "cancelled";
    if (cancellingAtAcceptance && ["completed", "failed", "cancelled"].includes(String(result.status))) {
      // A terminal response is exact attempt evidence, not authority to replace
      // a cancelling logical session. The cancellation reconciler owns settlement.
      if (atAcceptance?.status === "cancelling" && atAcceptance.attemptNumber === attemptNumber) {
        config.agentRegistry.updateRunIfCurrent(run.runId, { status: "cancelling", attemptNumber },
          { remoteRunId, finishedAt: new Date().toISOString(), workerLeaseUntil: null });
      }
      return { runId: run.runId, remoteRunId, attemptNumber, ...acceptedProvenanceFields,
        agentName: params.agentName, status: atAcceptance?.status ?? sessionAtAcceptance?.status ?? "cancelling",
        output: "Adapter returned a terminal response during cancellation; cancellation authority retains the outcome.",
        workSessionId: params.workSessionId };
    }

    if (useAsync && params.fireAndForget && params.scheduledExecutionPolicy?.executionMode === "bounded_file_write" &&
      ["completed", "failed", "cancelled"].includes(String(result.status))) {
      const currentRun = config.agentRegistry.getRun(run.runId);
      const runStillDispatchable =
        currentRun?.status === expectedDispatchStatus &&
        currentRun.attemptNumber === attemptNumber;
      if (!runStillDispatchable) {
        throw new Error("Run changed before provisional bounded-write acceptance could be recorded.");
      }
      config.agentRegistry.updateRun(run.runId, {
        status: "running",
        remoteRunId,
        attemptNumber,
        lastHeartbeatAt: new Date().toISOString(),
      });
      return {
        runId: run.runId,
        remoteRunId,
        attemptNumber,
        ...acceptedProvenanceFields,
        agentName: params.agentName,
        status: "running",
        output: "Agent accepted the task and is working. Observe via await_work_session_events or get_work_session.",
        workSessionId: params.workSessionId,
        ...(dispatched.executionReceipt ? { executionReceipt: dispatched.executionReceipt } : {}),
      };
    }
    if (useAsync && ["completed", "failed", "cancelled"].includes(String(result.status))) {
      const outputText = Array.isArray(result.output)
        ? result.output.flatMap((m) => m.parts?.map((p) => p.content ?? "").filter(Boolean) ?? []).join("\n")
        : "";
      config.agentRegistry.updateRun(run.runId, {
        status: result.status as "completed" | "failed" | "cancelled",
        remoteRunId,
        attemptNumber,
        outputPreview: outputText.slice(0, 2000),
        outputJson: serializeFinalAcpResult(result, outputText),
        errorMessage,
        finishedAt: new Date().toISOString(),
      });
      return {
        runId: run.runId,
        remoteRunId,
        attemptNumber,
        ...acceptedProvenanceFields,
        agentName: params.agentName,
        status: result.status as "completed" | "failed" | "cancelled",
        output: outputText,
        error: errorMessage,
        workSessionId: params.workSessionId,
        ...(dispatched.executionReceipt ? { executionReceipt: dispatched.executionReceipt } : {}),
      };
    }

    if (useAsync) {
      const currentRun = config.agentRegistry.getRun(run.runId);
      const currentSession = params.workSessionId ? config.workSessions.get(params.workSessionId) : undefined;
      const runStillDispatchable =
        currentRun?.status === expectedDispatchStatus &&
        currentRun.attemptNumber === attemptNumber;
      const sessionTerminal =
        currentSession !== undefined &&
        (isTerminalWorkSessionStatus(currentSession.status) || currentSession.status === "cancelling");

      if (!runStillDispatchable || sessionTerminal) {
        const cancellation = await cancelRemoteRunById(params.agentUrl, config.adapterSecret, remoteRunId);
        const status = config.agentRegistry.getRun(run.runId)?.status
          ?? (sessionTerminal ? currentSession?.status : "failed") ?? "failed";
        return {
          runId: run.runId,
          remoteRunId,
          attemptNumber,
          dispatchIdempotencyKey,
          ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
          agentName: params.agentName,
          status,
          output: `Adapter accepted the run after the logical session became ${status}; cancellation request ${cancellation.acknowledged ? "acknowledged" : "not acknowledged"}, awaiting termination proof.`,
          error: sessionTerminal ? `Session is ${currentSession?.status}` : `Run is ${currentRun?.status ?? "missing"}`,
          workSessionId: params.workSessionId,
          ...(dispatched.executionReceipt ? { executionReceipt: dispatched.executionReceipt } : {}),
        };
      }

      if (params.fireAndForget) {
        const updated = config.agentRegistry.updateRunIfCurrent(
          run.runId,
          { status: expectedDispatchStatus, attemptNumber },
          {
            status: "running",
            remoteRunId,
            attemptNumber,
            lastHeartbeatAt: new Date().toISOString(),
          },
        );
        if (!updated) {
          await cancelRemoteRunById(params.agentUrl, config.adapterSecret, remoteRunId);
          const latest = config.agentRegistry.getRun(run.runId);
          return {
            runId: run.runId,
            remoteRunId,
            attemptNumber,
            dispatchIdempotencyKey,
            ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
            agentName: params.agentName,
            status: latest?.status ?? "failed",
            output: "Adapter accepted the run, but the logical run changed before it could be marked running; remote attempt was cancelled.",
            error: "Run changed before dispatch acceptance could be recorded.",
            workSessionId: params.workSessionId,
            ...(dispatched.executionReceipt ? { executionReceipt: dispatched.executionReceipt } : {}),
          };
        }
        return {
          runId: run.runId,
          remoteRunId,
          attemptNumber,
          ...acceptedProvenanceFields,
          agentName: params.agentName,
          status: "running",
          output: "Agent accepted the task and is working. Observe via await_work_session_events or get_work_session.",
          workSessionId: params.workSessionId,
          ...(dispatched.executionReceipt ? { executionReceipt: dispatched.executionReceipt } : {}),
        };
      }

      const pollStart = Date.now();
      let afterSeq = params.workSessionId
        ? config.eventStore?.getLatestEvent(params.workSessionId)?.seq ?? 0
        : 0;
      while (Date.now() - pollStart < AGENT_SUBMIT_TIMEOUT_MS) {
        const current = config.agentRegistry.getRun(run.runId);
        const st = current?.status;
        if (st === "awaiting_review") {
          return {
            runId: run.runId,
            remoteRunId,
            attemptNumber,
            ...acceptedProvenanceFields,
            agentName: params.agentName,
            status: "awaiting_review",
            output: current?.outputPreview ?? "",
            workSessionId: params.workSessionId,
          };
        }
        if (st && (st === "completed" || st === "failed" || st === "approved" || st === "rejected")) {
          return {
            runId: run.runId,
            remoteRunId,
            attemptNumber,
            ...acceptedProvenanceFields,
            agentName: params.agentName,
            status: st,
            output: current?.outputPreview ?? "",
            error: current?.errorMessage,
            workSessionId: params.workSessionId,
          };
        }
        if (config.eventStore && params.workSessionId) {
          const remaining = Math.max(1, AGENT_SUBMIT_TIMEOUT_MS - (Date.now() - pollStart));
          try {
            const event = await config.eventStore.waitForMatchingEventAfter(
              params.workSessionId,
              afterSeq,
              (candidate) => candidate.payload.runId === run.runId,
              Math.min(2_000, remaining),
              undefined,
              (lastObservedSeq) => { afterSeq = Math.max(afterSeq, lastObservedSeq); },
            );
            if (event) afterSeq = Math.max(afterSeq, event.seq);
          } catch {
            await sleep(Math.min(250, remaining));
          }
        } else {
          await sleep(2000);
        }
      }
      return {
        runId: run.runId,
        remoteRunId,
        attemptNumber,
        ...acceptedProvenanceFields,
        agentName: params.agentName,
        status: "running",
        output: "Agent accepted the task and is working. Use list_pending_reviews or get_work_session to observe the submission.",
        workSessionId: params.workSessionId,
      };
    }

    const status = errorMessage ? "failed" : result.status ?? "completed";
    const outputText = result.output
      ?.flatMap((m) => m.parts?.map((p) => p.content ?? "").filter(Boolean) ?? [])
      .join("\n") ?? "";

    const elapsedMs = Date.now() - started;
    const outputPreview = outputText.slice(0, 2000);
    const outputJson = serializeFinalAcpResult(result, outputText);
    config.agentRegistry.updateRun(run.runId, {
      status,
      outputPreview,
      outputJson,
      ...initialReportDeliveryFields(outputJson, outputPreview),
      errorMessage,
      finishedAt: new Date().toISOString(),
    });

    if (params.workSessionId) {
      config.workSessions.logToolEvent({
        workSessionId: params.workSessionId,
        workspaceSessionId: params.workspaceSessionId ?? "",
        tool: `acp:${params.agentName}`,
        inputJson: params.task,
        outputSummary: outputText.slice(0, 1000),
        success: !errorMessage,
        elapsedMs,
      });
    }

    return {
      runId: run.runId,
      remoteRunId,
      attemptNumber,
      ...acceptedProvenanceFields,
      agentName: params.agentName,
      status,
      output: outputText,
      error: errorMessage,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (error instanceof AcpDispatchError && error.errorCode === "source_attempt_active") {
      config.agentRegistry.updateDispatchAttempt(dispatchIdempotencyKey, {
        status: "unstarted",
      });
      if (previousRunSnapshot && config.agentRegistry.getRun(run.runId)?.status !== "cancelling"
        && config.agentRegistry.getRun(run.runId)?.status !== "cancelled") {
        config.agentRegistry.updateRun(run.runId, {
          status: previousRunSnapshot.status,
          attemptNumber: previousRunSnapshot.attemptNumber,
          finishedAt: previousRunSnapshot.finishedAt ?? undefined,
          errorMessage: previousRunSnapshot.errorMessage ?? undefined,
        });
      }
      return {
        runId: run.runId,
        remoteRunId: run.remoteRunId,
        attemptNumber: previousRunSnapshot?.attemptNumber ?? run.attemptNumber ?? 1,
        dispatchIdempotencyKey,
        ...(params.agentId ?? run.agentId ? { agentId: params.agentId ?? run.agentId } : {}),
        agentName: params.agentName,
        status: "failed",
        output: "",
        error: errorMessage,
      };
    }
    const certainty = error instanceof AcpDispatchError
      ? error.certainty
      : requestState === "in_flight" ? "uncertain" : "rejected";
    const status = certainty === "uncertain" || requestState === "accepted" ? "dispatch_uncertain" : "failed";
    config.agentRegistry.updateDispatchAttempt(dispatchIdempotencyKey, {
      status: status === "dispatch_uncertain" ? "uncertain" : "rejected",
    });
    const currentStatus = config.agentRegistry.getRun(run.runId)?.status;
    if (currentStatus !== "cancelling" && currentStatus !== "cancelled") {
      config.agentRegistry.updateRun(run.runId, status === "dispatch_uncertain"
        ? { status, errorMessage, finishedAt: undefined }
        : { status, errorMessage, finishedAt: new Date().toISOString() });
    }

    return {
      runId: run.runId,
      remoteRunId: status === "dispatch_uncertain" ? undefined : run.remoteRunId,
      attemptNumber,
      dispatchIdempotencyKey,
      ...(params.agentId ?? run.agentId ? { agentId: params.agentId ?? run.agentId } : {}),
      agentName: params.agentName,
      status: status === "dispatch_uncertain" ? "uncertain" : "failed",
      output: "",
      error: errorMessage,
    };
  }
}
