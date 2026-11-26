/**
 * Live `kontrol qualify cancellation` workflow.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { signWorkerToken, TOKEN_TTL_MS } from "../../../acp-worker-token.mjs";
import { openDatabase } from "../../../db/client.js";
import { deriveAgentSubjectFingerprint } from "../../../qualification/runtime-qualification.js";
import { callMcpTool, connectReviewerMcp, fetchLiveServerIdentity, flagValue, sleep } from "../context.js";
import { importQualificationReceipt } from "../receipt-import.js";

export async function runQualifyCancellation(args: string[]): Promise<Record<string, unknown>> {
  const workspacePath = resolve(flagValue(args, "--workspace") ?? process.env.KONTROL_UAT_WORKSPACE ?? ".kontrol-uat");
  const agentName = flagValue(args, "--agent") ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT ?? "hermes-agent";
  const { client, config } = await connectReviewerMcp();

  try {
    const opened = await callMcpTool(client, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    const serverId = await fetchLiveServerIdentity(client, workspaceId);

    const dispatched = await callMcpTool(client, "submit_to_coding_agent", {
      task: "Run a long-running hold check (`npm run uat:hold` or sleep 60) so cancellation can be qualified while active.",
      workspaceId,
      agentName,
      dispatchIntent: "required_delegate",
      completionPolicy: "webui_approval_required",
      clientMutationId: `qualify-cancel-${Date.now()}`,
    });
    const workSessionId = String(dispatched.workSessionId ?? "");
    if (!workSessionId) throw new Error("submit_to_coding_agent returned no workSessionId");

    const observedStates: string[] = [];
    const noteState = (s: unknown) => {
      if (typeof s === "string" && s.length > 0 && observedStates[observedStates.length - 1] !== s) {
        observedStates.push(s);
      }
    };

    const activeDeadline = Date.now() + 120_000;
    let sawRunning = false;
    let execution: Record<string, unknown> | undefined;
    while (Date.now() < activeDeadline) {
      const snap = await callMcpTool(client, "get_work_session_snapshot", { sessionId: workSessionId });
      noteState(snap.status);
      execution = snap.execution as Record<string, unknown> | undefined;
      if (snap.status === "in_progress" && execution?.executionState === "running") {
        sawRunning = true;
        break;
      }
      await sleep(2_000);
    }
    if (!sawRunning || !execution) {
      throw new Error(`Worker never reached active running state on ${workSessionId} (observed: ${observedStates.join(" -> ")})`);
    }

    await callMcpTool(client, "cancel_work_session", {
      sessionId: workSessionId,
      clientMutationId: `qualify-cancel-stop-${Date.now()}`,
    });

    const terminalDeadline = Date.now() + 120_000;
    let reachedCancelled = false;
    while (Date.now() < terminalDeadline) {
      const snap = await callMcpTool(client, "get_work_session_snapshot", { sessionId: workSessionId });
      noteState(snap.status);
      if (snap.status === "cancelled") {
        reachedCancelled = true;
        break;
      }
      await sleep(2_000);
    }
    if (!reachedCancelled) {
      throw new Error(`Work session ${workSessionId} did not reach terminal cancelled state (observed: ${observedStates.join(" -> ")})`);
    }

    const db = openDatabase(config.stateDir);
    let leaseReleased = false;
    try {
      const lease = db.sqlite.prepare("select workspace_session_id from workspace_leases where work_session_id = ?").get(workSessionId);
      leaseReleased = !lease;
    } finally {
      db.close();
    }
    if (!leaseReleased) {
      throw new Error(`Workspace lease for cancelled work session ${workSessionId} is still held.`);
    }

    const subjectFp = deriveAgentSubjectFingerprint("worker_cancellation", {
      buildId: serverId.buildId,
      agentId: typeof execution.agentId === "string" ? execution.agentId : undefined,
      agentGeneration: typeof execution.adapterGeneration === "string" ? execution.adapterGeneration : undefined,
      runtimeGeneration: typeof execution.runtimeGeneration === "string" ? execution.runtimeGeneration : undefined,
      provider: typeof execution.provider === "string" ? execution.provider : undefined,
      model: typeof execution.model === "string" ? execution.model : undefined,
      providerConfigSha256: typeof execution.providerConfigSha256 === "string" ? execution.providerConfigSha256 : undefined,
    });
    const dbCancel = openDatabase(config.stateDir);
    let remoteTerminationConfirmed = false;
    let staleAttemptRejected = false;
    try {
      const runRow = dbCancel.sqlite.prepare("select run_id, status, finished_at, attempt_number, agent_id from acp_runs where work_session_id = ? order by created_at desc limit 1")
        .get(workSessionId) as { run_id?: string; status?: string; finished_at?: string | null; attempt_number?: number; agent_id?: string } | undefined;
      const attemptRow = runRow?.run_id
        ? dbCancel.sqlite.prepare("select dispatch_idempotency_key, attempt_number, agent_id from acp_run_dispatch_attempts where run_id = ? order by attempt_number desc limit 1")
            .get(runRow.run_id) as { dispatch_idempotency_key?: string; attempt_number?: number; agent_id?: string } | undefined
        : undefined;
      remoteTerminationConfirmed = Boolean(runRow && runRow.status === "cancelled" && runRow.finished_at);
      const agentSecret = process.env.KONTROL_ACP_AGENT_SECRET || config.acpAgentSecret;
      if (agentSecret && runRow?.run_id && (attemptRow?.agent_id || runRow.agent_id)) {
        const staleToken = signWorkerToken({
          tokenVersion: 2,
          role: "worker",
          workSessionId,
          workspaceSessionId: workspaceId,
          runId: runRow.run_id,
          attemptNumber: attemptRow?.attempt_number ?? runRow.attempt_number ?? 1,
          agentId: attemptRow?.agent_id ?? runRow.agent_id,
          ...(attemptRow?.dispatch_idempotency_key ? { dispatchIdempotencyKey: attemptRow.dispatch_idempotency_key } : {}),
          exp: Date.now() + TOKEN_TTL_MS,
        }, agentSecret);
        const mcpUrl = process.env.KONTROL_UAT_URL ?? `http://127.0.0.1:${config.port}/mcp`;
        const staleClient = new Client({ name: "kontrol-qualify-stale-probe", version: "1.0.0" });
        const staleTransport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
          requestInit: { headers: { "x-kontrol-worker-token": staleToken } },
        });
        let staleRejectionReason: string | undefined;
        try {
          await staleClient.connect(staleTransport);
          const probe = await staleClient.callTool({
            name: "post_agent_message",
            arguments: { sessionId: workSessionId, kind: "note", title: "stale", body: "must fail" },
          });
          const isErr = Boolean((probe as { isError?: boolean }).isError);
          const text = ((probe as { content?: Array<{ text?: string }> }).content ?? [])
            .map((c) => c.text ?? "")
            .join(" ");
          if (isErr && /(forbidden|unauthorized|cancelled|cancelling|stale|revoked|terminal|worker|403|401|409)/i.test(text)) {
            staleAttemptRejected = true;
            staleRejectionReason = text.slice(0, 200);
          } else {
            throw new Error(`Stale worker probe did not return an authenticated operation-specific rejection (isError=${isErr}, text=${text.slice(0, 160)})`);
          }
        } catch (probeErr) {
          // K-148-009: NEVER treat network/transport failure as positive stale-attempt rejection!
          const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
          const isAuthHttpRejection = /(?:^|\b)(?:401|403|409)(?:\b|$)|unauthorized|forbidden|invalid.*token|stale.*attempt|worker.*cancelled/i.test(msg);
          const isTransportFailure = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|socket hang up|network|502|503|504|500/i.test(msg);
          if (isAuthHttpRejection && !isTransportFailure) {
            staleAttemptRejected = true;
            staleRejectionReason = msg.slice(0, 200);
          } else {
            throw new Error(`Cancellation qualification inconclusive: stale worker probe failed with non-authoritative error: ${msg}`);
          }
        } finally {
          await staleClient.close().catch(() => undefined);
        }
        void staleRejectionReason;
      }
    } finally {
      dbCancel.close();
    }
    if (!remoteTerminationConfirmed || !staleAttemptRejected) {
      throw new Error(`Cancellation qualification did not confirm remote termination (${remoteTerminationConfirmed}) and stale attempt rejection (${staleAttemptRejected})`);
    }
    const receiptPath = join(config.stateDir, "qualification", "worker-cancellation-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    writeFileSync(receiptPath, `${JSON.stringify({
      kind: "worker_cancellation",
      buildId: serverId.buildId,
      serverVersion: serverId.serverVersion,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      subjectFingerprint: subjectFp,
      status: "passed",
      workspaceSessionId: workspaceId,
      workSessionId,
      agentId: execution.agentId,
      agentName: execution.agentName,
      agentGeneration: execution.adapterGeneration,
      provider: execution.provider,
      model: execution.model,
      providerConfigSha256: execution.providerConfigSha256,
      evidence: {
        workSessionId,
        observedStates,
        leaseReleased,
        remoteTerminationConfirmed,
        staleAttemptRejected,
        executionIdentitySha256: execution.executionIdentitySha256,
        execution,
      },
    }, null, 2)}\n`, { mode: 0o600 });
    return importQualificationReceipt(receiptPath, { strict: true });
  } finally {
    await client.close().catch(() => undefined);
  }
}
