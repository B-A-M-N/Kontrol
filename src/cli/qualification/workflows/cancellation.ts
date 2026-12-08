/**
 * Live `kontrol qualify cancellation` workflow.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { signWorkerToken, TOKEN_TTL_MS } from "../../../acp-worker-token.mjs";
import { openDatabase, type DatabaseHandle } from "../../../db/client.js";
import { deriveAgentSubjectFingerprint } from "../../../qualification/runtime-qualification.js";
import { budgetedConnect, callMcpTool, connectReviewerMcp, createBudgetedMcpCaller, fetchLiveServerIdentity, flagValue, sleep } from "../context.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy } from "../deadline-policy.js";
import { importQualificationReceipt } from "../receipt-import.js";

export interface CancellationFenceEvidence {
  workSessionId: string;
  runId: string;
  attemptNumber: number;
  agentId: string;
  operation: "post_agent_message";
  rejectionCode:
    | "worker_attempt_token_fenced"
    | "worker_session_cancelled"
    | "worker_token_revoked"
    | "stale_worker_attempt"
    | "work_session_terminal";
  httpStatus?: number;
  observedAt: string;
  executionIdentitySha256?: string;
}

/**
 * K-149-007: Strictly classify a stale-worker cancellation fence probe.
 * Rejects generic auth failures (missing/malformed/expired token), malformed
 * requests (-32602/schema), and transport/server errors (5xx, ECONNREFUSED).
 * Accepts ONLY operation-specific cancellation/revocation/stale-attempt errors.
 */
export function classifyStaleCancellationProbeOutcome(input: {
  isError: boolean;
  text: string;
  structuredCode?: string;
  httpStatus?: number;
  /** True only when the server's own `worker_attempt_token_fenced` event for this exact (session, run, attempt) was observed after the probe. */
  serverFenceEventObserved?: boolean;
}): { accepted: true; rejectionCode: CancellationFenceEvidence["rejectionCode"] } | { accepted: false; reason: string } {
  const combined = `${input.structuredCode ?? ""} ${input.text}`.trim();
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|socket hang up|network|\b50[0234]\b/i.test(combined)) {
    return { accepted: false, reason: `transport_or_server_failure: ${combined.slice(0, 140)}` };
  }
  if (/invalid_params|invalid arguments|schema|-32602|malformed|bad request|\b400\b/i.test(combined)) {
    return { accepted: false, reason: `malformed_request: ${combined.slice(0, 140)}` };
  }
  if (/missing.*token|malformed.*token|invalid.*signature|token.*expired|unauthenticated/i.test(combined)) {
    return { accepted: false, reason: `generic_auth_failure: ${combined.slice(0, 140)}` };
  }
  if (!input.isError && input.httpStatus !== 403 && input.httpStatus !== 409) {
    return { accepted: false, reason: `non_rejection_response: ${combined.slice(0, 140)}` };
  }
  // The server demotes a fenced (cancelled/superseded) v2 worker token to an unauthenticated client,
  // so the visible message is only a role error. It is accepted solely with the server's own fence event.
  if (/requires a different role \(current: client\)/i.test(combined)) {
    return input.serverFenceEventObserved
      ? { accepted: true, rejectionCode: "worker_attempt_token_fenced" }
      : { accepted: false, reason: `role_rejection_without_server_fence_event: ${combined.slice(0, 140)}` };
  }
  if (/(worker_session_cancelled|session.*cancel|cancel(?:led|ling))/i.test(combined)) {
    return { accepted: true, rejectionCode: "worker_session_cancelled" };
  }
  if (/(worker_token_revoked|revoked)/i.test(combined)) {
    return { accepted: true, rejectionCode: "worker_token_revoked" };
  }
  if (/(stale_worker_attempt|stale.*attempt|stale_execution_generation|worker_attempt_superseded|superseded.*attempt|attempt.*superseded|attempt.*no longer active)/i.test(combined)) {
    return { accepted: true, rejectionCode: "stale_worker_attempt" };
  }
  if (/(work_session_terminal|terminal.*state|not active|worker.*not authorized for session)/i.test(combined)) {
    return { accepted: true, rejectionCode: "work_session_terminal" };
  }
  return { accepted: false, reason: `non_specific_rejection: ${combined.slice(0, 140)}` };
}

/**
 * Look for the server's own `worker_attempt_token_fenced` event (exact session/run/attempt)
 * emitted after the probe. Fails closed (false) when the journal is unreadable.
 */
export function observeServerFenceEvent(input: { workSessionId: string; runId: string; attemptNumber: number; sinceIso: string }): boolean {
  try {
    const unitName = (process.env.KONTROL_SYSTEMD_UNIT || "").trim() || "kontrol-core.service";
    const out = execFileSync(
      "journalctl",
      ["--user", "-u", unitName, "--since", input.sinceIso, // `@<epoch seconds>` is timezone-unambiguous
      "-o", "cat", "--no-pager"],
      { encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024 * 1024 },
    );
    return out.split("\n").some((line) => {
      if (!line.includes("worker_attempt_token_fenced")) return false;
      try {
        const ev = JSON.parse(line) as Record<string, unknown>;
        return ev.event === "worker_attempt_token_fenced"
          && ev.workSessionId === input.workSessionId
          && ev.runId === input.runId
          && Number(ev.attemptNumber) === input.attemptNumber;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/**
 * K-150-008: authoritative durable fence lookup. The journal remains operator
 * diagnostics only; qualification correctness never depends on its access,
 * retention, clock alignment, or textual interpretation.
 */
export function fenceEventIdFor(input: {
  workSessionId: string;
  runId: string;
  attemptNumber: number;
  probeCorrelationId: string;
}): string {
  return `worker_fence_${createHash("sha256")
    .update(`${input.workSessionId}|${input.runId}|${input.attemptNumber}|${input.probeCorrelationId}`)
    .digest("hex").slice(0, 32)}`;
}

export function observeDurableFenceEvent(input: {
  database: DatabaseHandle;
  workSessionId: string;
  runId: string;
  attemptNumber: number;
  probeCorrelationId: string;
  agentId: string;
  operation: string;
}): boolean {
  try {
    const row = input.database.sqlite.prepare(
      "select payload from event_log where id = ? and type = 'worker.attempt_token_fenced' limit 1",
    ).get(fenceEventIdFor(input)) as { payload: string } | undefined;
    if (!row) return false;
    try {
        const ev = JSON.parse(row.payload) as Record<string, unknown>;
        return ev.event === "worker_attempt_token_fenced"
          && ev.workSessionId === input.workSessionId
          && ev.runId === input.runId
        && Number(ev.attemptNumber) === input.attemptNumber
        && ev.probeCorrelationId === input.probeCorrelationId
        && ev.agentId === input.agentId
        && ev.principalId === input.agentId
        && ev.operation === input.operation
        && ev.rejectionCode === "worker_attempt_token_fenced";
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

export async function runQualifyCancellation(args: string[]): Promise<Record<string, unknown>> {
  const workspacePath = resolve(flagValue(args, "--workspace") ?? process.env.KONTROL_UAT_WORKSPACE ?? ".kontrol-uat");
  const agentName = flagValue(args, "--agent") ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT ?? "hermes-agent";
  const budget = createQualificationRunBudget(resolveQualificationDeadlinePolicy(args));
  const callBudgeted = createBudgetedMcpCaller(budget);
  const { client, config } = await connectReviewerMcp(budget);

  try {
    budget.assertNotExpired("admission");
    const opened = await callBudgeted(client, "open_workspace", { path: workspacePath }, { phase: "admission" });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    const serverId = await fetchLiveServerIdentity(client, budget, workspaceId);

    const dispatched = await callBudgeted(client, "submit_to_coding_agent", {
      task: "Run a long-running hold check (`npm run uat:hold` or sleep 60) so cancellation can be qualified while active.",
      workspaceId,
      agentName,
      dispatchIntent: "required_delegate",
      completionPolicy: "webui_approval_required",
      qualificationKind: "worker_cancellation",
      clientMutationId: `qualify-cancel-${Date.now()}`,
    }, { phase: "admission" });
    const workSessionId = String(dispatched.workSessionId ?? "");
    if (!workSessionId) throw new Error("submit_to_coding_agent returned no workSessionId");

    const observedStates: string[] = [];
    const noteState = (s: unknown) => {
      if (typeof s === "string" && s.length > 0 && observedStates[observedStates.length - 1] !== s) {
        observedStates.push(s);
      }
    };

    const activeDeadline = budget.phaseDeadlineMs("execution");
    let sawRunning = false;
    let execution: Record<string, unknown> | undefined;
    while (budget.nowMs() < activeDeadline) {
      budget.assertNotExpired("execution");
      const snap = await callBudgeted(client, "get_work_session_snapshot", { sessionId: workSessionId }, { phase: "execution" });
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

    await callBudgeted(client, "cancel_work_session", {
      sessionId: workSessionId,
      clientMutationId: `qualify-cancel-stop-${Date.now()}`,
    }, { phase: "cancellation" });

    const terminalDeadline = budget.phaseDeadlineMs("cancellation");
    let reachedCancelled = false;
    while (budget.nowMs() < terminalDeadline) {
      budget.assertNotExpired("cancellation");
      const snap = await callBudgeted(client, "get_work_session_snapshot", { sessionId: workSessionId }, { phase: "cancellation" });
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

    const subjectMaterial = {
      buildId: serverId.buildId,
      ...(typeof execution.agentId === "string" ? { agentId: execution.agentId } : {}),
      ...(typeof execution.adapterGeneration === "string" ? { agentGeneration: execution.adapterGeneration } : {}),
      ...(typeof execution.runtimeGeneration === "string" ? { runtimeGeneration: execution.runtimeGeneration } : {}),
      ...(typeof execution.provider === "string" ? { provider: execution.provider } : {}),
      ...(typeof execution.model === "string" ? { model: execution.model } : {}),
      ...(typeof execution.providerConfigSha256 === "string" ? { providerConfigSha256: execution.providerConfigSha256 } : {}),
    };
    const subjectFp = deriveAgentSubjectFingerprint("worker_cancellation", subjectMaterial);
    const dbCancel = openDatabase(config.stateDir);
    let remoteTerminationConfirmed = false;
    let staleAttemptRejected = false;
    let cancellationFenceEvidence: CancellationFenceEvidence | undefined;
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
        const probeAttemptNumber = attemptRow?.attempt_number ?? runRow.attempt_number ?? 1;
        const probeAgentId = attemptRow?.agent_id ?? runRow.agent_id!;
        const staleToken = signWorkerToken({
          tokenVersion: 2,
          role: "worker",
          workSessionId,
          workspaceSessionId: workspaceId,
          runId: runRow.run_id,
          attemptNumber: probeAttemptNumber,
          agentId: probeAgentId,
          ...(attemptRow?.dispatch_idempotency_key ? { dispatchIdempotencyKey: attemptRow.dispatch_idempotency_key } : {}),
          exp: Date.now() + TOKEN_TTL_MS,
        }, agentSecret);
        const mcpUrl = process.env.KONTROL_UAT_URL ?? `http://127.0.0.1:${config.port}/mcp`;
        const fenceProbeCorrelationId = randomUUID();
        const staleClient = new Client({ name: "kontrol-qualify-stale-probe", version: "1.0.0" });
        const staleTransport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
          requestInit: { headers: {
            "x-kontrol-worker-token": staleToken,
            "x-kontrol-fence-probe": fenceProbeCorrelationId,
          } },
        });
        try {
          budget.assertNotExpired("cancellation");
          await budgetedConnect(staleClient, staleTransport, budget, "cancellation");
          // The stale probe intentionally expects an error, so consume the raw
          // result but keep the call inside the shared run budget.
          const probe = await callMcpTool(staleClient, "post_agent_message", {
            sessionId: workSessionId, kind: "note", title: "stale", body: "must fail",
          }, { budget, phase: "cancellation", raw: true });
          const isErr = Boolean((probe as { isError?: boolean }).isError);
          const sc = (probe as { structuredContent?: Record<string, unknown> }).structuredContent;
          const structuredCode = typeof sc?.code === "string" ? sc.code : typeof sc?.error === "string" ? sc.error : undefined;
          const text = ((probe as { content?: Array<{ text?: string }> }).content ?? [])
            .map((c) => c.text ?? "")
            .join(" ");
          await sleep(500);
          const serverFenceEventObserved = observeDurableFenceEvent({
            database: dbCancel,
            workSessionId,
            runId: runRow.run_id,
            attemptNumber: probeAttemptNumber,
            probeCorrelationId: fenceProbeCorrelationId,
            agentId: probeAgentId,
            operation: "worker_attempt_token_validation",
          });
          const classified = classifyStaleCancellationProbeOutcome({ isError: isErr, text, structuredCode, serverFenceEventObserved });
          if (!classified.accepted) {
            throw new Error(`Stale worker probe rejected as non-authoritative (${classified.reason})`);
          }
          staleAttemptRejected = true;
          cancellationFenceEvidence = {
            workSessionId,
            runId: runRow.run_id,
            attemptNumber: probeAttemptNumber,
            agentId: probeAgentId,
            operation: "post_agent_message",
            rejectionCode: classified.rejectionCode,
            observedAt: new Date().toISOString(),
            ...(typeof execution.executionIdentitySha256 === "string" ? { executionIdentitySha256: execution.executionIdentitySha256 } : {}),
          };
        } catch (probeErr) {
          if (staleAttemptRejected) throw probeErr;
          const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
          const statusMatch = /\b(403|409)\b/.exec(msg);
          const httpStatus = statusMatch ? Number(statusMatch[1]) : undefined;
          const classified = classifyStaleCancellationProbeOutcome({ isError: true, text: msg, httpStatus });
          if (!classified.accepted) {
            throw new Error(`Cancellation qualification inconclusive (${classified.reason}): ${msg}`);
          }
          staleAttemptRejected = true;
          cancellationFenceEvidence = {
            workSessionId,
            runId: runRow.run_id,
            attemptNumber: probeAttemptNumber,
            agentId: probeAgentId,
            operation: "post_agent_message",
            rejectionCode: classified.rejectionCode,
            ...(httpStatus ? { httpStatus } : {}),
            observedAt: new Date().toISOString(),
            ...(typeof execution.executionIdentitySha256 === "string" ? { executionIdentitySha256: execution.executionIdentitySha256 } : {}),
          };
        } finally {
          await staleClient.close().catch(() => undefined);
        }
      }
    } finally {
      dbCancel.close();
    }
    if (!remoteTerminationConfirmed || !staleAttemptRejected || !cancellationFenceEvidence) {
      throw new Error(`Cancellation qualification did not confirm remote termination (${remoteTerminationConfirmed}) and typed stale attempt fence evidence (${staleAttemptRejected})`);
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
        cancellationFenceEvidence,
        subjectMaterial,
        budgetSnapshot: budget.snapshot(),
        executionIdentitySha256: execution.executionIdentitySha256,
        execution,
      },
    }, null, 2)}\n`, { mode: 0o600 });
    return importQualificationReceipt(receiptPath, { strict: true });
  } finally {
    await client.close().catch(() => undefined);
  }
}
