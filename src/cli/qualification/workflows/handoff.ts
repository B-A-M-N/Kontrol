/**
 * Live `kontrol qualify handoff` workflow.
 */
import { createHash, randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { signWorkerToken, TOKEN_TTL_MS } from "../../../acp-worker-token.mjs";
import { openDatabase } from "../../../db/client.js";
import { deriveHandoffSubjectFingerprint } from "../../../qualification/runtime-qualification.js";
import {
  callMcpTool,
  claimPendingReviewHandoffIfPresent,
  connectReviewerMcp,
  fetchLiveServerIdentity,
  flagValue,
  sleep,
  createBudgetedMcpCaller,
} from "../context.js";
import { prepareQualificationWorkspace } from "../fixture-workspace.js";
import { cleanupQualificationWorkSession } from "../lifecycle.js";
import { importQualificationReceipt } from "../receipt-import.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy } from "../deadline-policy.js";

export async function runQualifyHandoff(args: string[]): Promise<Record<string, unknown>> {
  const budget = createQualificationRunBudget(resolveQualificationDeadlinePolicy(args));
  const callBudgeted = createBudgetedMcpCaller(budget);
  const ws = prepareQualificationWorkspace(args, "handoff");
  const workspacePath = ws.workspacePath;
  const fromAgent = flagValue(args, "--from") ?? "cli-coding-agent";
  const toAgent = flagValue(args, "--to") ?? "hermes-agent";
  const { client, config } = await connectReviewerMcp(budget);
  let qualificationWorkSessionId: string | undefined;
  let primaryError: unknown;

  try {
    const opened = await callBudgeted(client, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    const serverId = await fetchLiveServerIdentity(client, budget, workspaceId);
    const sourceNonce = `HANDOFF_SOURCE_NONCE_${randomUUID()}`;

    const dispatched = await callBudgeted(client, "submit_to_coding_agent", {
      task: `Do NOT modify any files. Read math.js, include the exact verification token ${sourceNonce} in your final response, and finish your turn so Kontrol captures submission #1.`,
      taskKind: "implementation",
      workspaceId,
      agentName: fromAgent,
      dispatchIntent: "required_delegate",
      completionPolicy: "webui_approval_required",
      qualificationKind: "worker_handoff",
      clientMutationId: `qualify-handoff-start-${Date.now()}`,
    });
    const workSessionId = String(dispatched.workSessionId ?? "");
    qualificationWorkSessionId = workSessionId || undefined;

    const waitSub = async (num: number) => {
      const deadline = Date.now() + 600_000;
      while (Date.now() < deadline) {
        const snap = await callBudgeted(client, "get_work_session_snapshot", { sessionId: workSessionId });
        const sub = snap.latestSubmission as Record<string, unknown> | undefined;
        if (snap.status === "awaiting_review" && sub && Number(sub.submissionNumber) === num) return { snap, sub };
        if (["failed", "failed_protocol", "cancelled", "rejected"].includes(String(snap.status ?? ""))) {
          throw new Error(`Work session ${workSessionId} entered terminal status=${String(snap.status)} while waiting for submission #${num}`);
        }
        await sleep(3_000);
      }
      throw new Error(`Timed out waiting for submission #${num} during handoff qualification`);
    };

    const first = await waitSub(1);
    const sourceExec = first.snap.execution as Record<string, unknown> | undefined;
    if (Number(first.sub.additions ?? 0) !== 0 || Number(first.sub.removals ?? 0) !== 0) {
      throw new Error(
        `Handoff submission #1 must have 0 changed lines in a clean workspace (additions=${String(first.sub.additions)}, removals=${String(first.sub.removals)})`,
      );
    }

    const dbSourceVerify = openDatabase(config.stateDir);
    let sourceNonceVerified = false;
    try {
      const runOut = dbSourceVerify.sqlite.prepare(
        "select output_preview, output_json from acp_runs where work_session_id = ? order by created_at desc limit 1",
      ).get(workSessionId) as { output_preview?: string | null; output_json?: string | null } | undefined;
      const subOut = dbSourceVerify.sqlite.prepare(
        "select message, summary_json, files_json from work_session_submissions where id = ? limit 1",
      ).get(String(first.sub.submissionId)) as { message?: string | null; summary_json?: string | null; files_json?: string | null } | undefined;
      if (subOut?.files_json) {
        const parsedFiles = JSON.parse(subOut.files_json) as unknown[];
        if (Array.isArray(parsedFiles) && parsedFiles.length > 0) {
          throw new Error(`Handoff submission #1 unexpectedly modified files: ${subOut.files_json}`);
        }
      }
      const eventRows = dbSourceVerify.sqlite.prepare(
        "select payload from event_log where session_id = ? order by seq asc",
      ).all(workSessionId) as Array<{ payload?: string | null }>;
      const combined = [
        runOut?.output_preview ?? "",
        runOut?.output_json ?? "",
        subOut?.message ?? "",
        subOut?.summary_json ?? "",
        ...eventRows.map((r) => r.payload ?? ""),
      ].join("\n");
      sourceNonceVerified = combined.includes(sourceNonce);
    } finally {
      dbSourceVerify.close();
    }
    if (!sourceNonceVerified) {
      throw new Error(
        `Source agent (${fromAgent}) did not echo expected task nonce ${sourceNonce}; stdin task delivery failed or task was dropped.`,
      );
    }

    await claimPendingReviewHandoffIfPresent(
      client,
      config.stateDir,
      workSessionId,
      String(first.sub.submissionId),
      Number(first.sub.reviewEpoch ?? 1),
      budget,
    );
    await callBudgeted(client, "provide_review_feedback", {
      sessionId: workSessionId,
      submissionId: String(first.sub.submissionId),
      diffSha256: String(first.sub.diffSha256 ?? ""),
      reviewEpoch: Number(first.sub.reviewEpoch ?? 1),
      verdict: "changes_requested",
      comments: "Handoff qualification: request changes and transfer to destination agent. Do NOT modify any files; inspect math.js and finish your turn to submit for review.",
      handoff: {
        toAgent,
        reason: "Live handoff qualification",
      },
      clientMutationId: `qualify-handoff-cr-${Date.now()}`,
    });

    const second = await waitSub(2);
    const destExec = second.snap.execution as Record<string, unknown> | undefined;
    const handoffTransfer = second.snap.handoffTransfer as Record<string, unknown> | undefined;
    if (!sourceExec?.agentId || !destExec?.agentId || sourceExec.agentId === destExec.agentId) {
      throw new Error(`Handoff qualification requires two distinct agent identities (source=${String(sourceExec?.agentId)}, dest=${String(destExec?.agentId)})`);
    }
    if (handoffTransfer?.state !== "committed") {
      throw new Error(`Handoff transfer must reach committed state (observed: ${String(handoffTransfer?.state ?? "missing")})`);
    }
    await claimPendingReviewHandoffIfPresent(
      client,
      config.stateDir,
      workSessionId,
      String(second.sub.submissionId),
      Number(second.sub.reviewEpoch ?? 2),
      budget,
    ).catch(() => undefined);
    await callBudgeted(client, "provide_review_feedback", {
      sessionId: workSessionId,
      submissionId: String(second.sub.submissionId),
      diffSha256: String(second.sub.diffSha256 ?? ""),
      reviewEpoch: Number(second.sub.reviewEpoch ?? 2),
      verdict: "approve",
      comments: "Handoff qualification approved.",
      clientMutationId: `qualify-handoff-approve-${Date.now()}`,
    }).catch(() => undefined);

    const dbHandoff = openDatabase(config.stateDir);
    let contextPacketShaVerified = false;
    let staleSourceRejected = false;
    let noSecondSourceAttempt = false;
    let firstSubmissionProducerAttempt = 0;
    let secondSubmissionProducerAttempt = 0;
    try {
      const handoffRow = dbHandoff.sqlite.prepare(
        "select payload from event_log where session_id = ? and type = 'session.handoff' order by seq desc limit 1",
      ).get(workSessionId) as { payload?: string } | undefined;
      const handoffPayload = handoffRow?.payload ? JSON.parse(handoffRow.payload) as Record<string, unknown> : undefined;
      const transferId = typeof handoffPayload?.transferId === "string" ? handoffPayload.transferId : undefined;
      const expectedToAgentId = typeof handoffPayload?.toAgentId === "string" ? handoffPayload.toAgentId : undefined;

      const ctxRows = dbHandoff.sqlite.prepare(
        "select payload from event_log where session_id = ? and type = 'session.handoff.context' order by seq desc limit 5",
      ).all(workSessionId) as Array<{ payload?: string }>;
      for (const row of ctxRows) {
        if (!row.payload) continue;
        const ctxPayload = JSON.parse(row.payload) as Record<string, unknown>;
        if (transferId && ctxPayload.transferId !== transferId) continue;
        const sha = typeof ctxPayload.contextTransferSha256 === "string" ? ctxPayload.contextTransferSha256 : undefined;
        const packet = ctxPayload.contextTransferPacket;
        if (sha && packet && typeof packet === "object") {
          const recomputed = createHash("sha256").update(JSON.stringify(packet), "utf8").digest("hex");
          contextPacketShaVerified = recomputed === sha;
          break;
        }
      }

      const runRow = dbHandoff.sqlite.prepare(
        "select run_id from acp_runs where work_session_id = ? order by created_at desc limit 1",
      ).get(workSessionId) as { run_id?: string } | undefined;
      const attemptRows = runRow?.run_id
        ? dbHandoff.sqlite.prepare(
            "select agent_id, attempt_number, dispatch_idempotency_key, status from acp_run_dispatch_attempts where run_id = ? order by attempt_number asc",
          ).all(runRow.run_id) as Array<{ agent_id?: string; attempt_number?: number; dispatch_idempotency_key?: string; status?: string }>
        : [];
      const sourceAttempts = attemptRows.filter((a) => a.agent_id === String(sourceExec.agentId));
      const destAttempts = attemptRows.filter((a) => a.agent_id === String(destExec.agentId));
      noSecondSourceAttempt =
        attemptRows.length === 2
        && sourceAttempts.length === 1
        && destAttempts.length === 1
        && attemptRows[0]?.attempt_number === 1
        && attemptRows[0]?.agent_id === String(sourceExec.agentId)
        && attemptRows[1]?.attempt_number === 2
        && attemptRows[1]?.agent_id === String(destExec.agentId);
      const destMatchesHandoff = Boolean(
        noSecondSourceAttempt
        && (!expectedToAgentId || attemptRows[1]?.agent_id === expectedToAgentId),
      );
      if (!destMatchesHandoff) {
        throw new Error(
          `Handoff dispatch attempt sequence mismatch: expected [1:${String(sourceExec.agentId)}, 2:${String(expectedToAgentId ?? destExec.agentId)}], got ${JSON.stringify(attemptRows)}`,
        );
      }

      const subRows = dbHandoff.sqlite.prepare(
        "select submission_number, producer_attempt_number, producer_agent_id from work_session_submissions where work_session_id = ? order by submission_number asc",
      ).all(workSessionId) as Array<{ submission_number: number; producer_attempt_number?: number | null; producer_agent_id?: string | null }>;
      const sub1Row = subRows.find((s) => s.submission_number === 1);
      const sub2Row = subRows.find((s) => s.submission_number === 2);
      firstSubmissionProducerAttempt = Number(sub1Row?.producer_attempt_number ?? 0);
      secondSubmissionProducerAttempt = Number(sub2Row?.producer_attempt_number ?? 0);
      if (
        firstSubmissionProducerAttempt !== 1
        || sub1Row?.producer_agent_id !== String(sourceExec.agentId)
        || secondSubmissionProducerAttempt !== 2
        || sub2Row?.producer_agent_id !== String(destExec.agentId)
      ) {
        throw new Error(`Handoff submission producer provenance mismatch: ${JSON.stringify(subRows)}`);
      }

      const sourceAttempt = attemptRows[0];
      const agentSecret = process.env.KONTROL_ACP_AGENT_SECRET || config.acpAgentSecret;
      if (destMatchesHandoff && runRow?.run_id && sourceAttempt?.agent_id && agentSecret) {
        const staleSourceToken = signWorkerToken({
          tokenVersion: 2,
          role: "worker",
          workSessionId,
          workspaceSessionId: workspaceId,
          runId: runRow.run_id,
          attemptNumber: sourceAttempt.attempt_number ?? 1,
          agentId: sourceAttempt.agent_id,
          ...(sourceAttempt.dispatch_idempotency_key ? { dispatchIdempotencyKey: sourceAttempt.dispatch_idempotency_key } : {}),
          exp: Date.now() + TOKEN_TTL_MS,
        }, agentSecret);
        const mcpUrl = process.env.KONTROL_UAT_URL ?? `http://127.0.0.1:${config.port}/mcp`;
        const staleClient = new Client({ name: "kontrol-qualify-stale-source", version: "1.0.0" });
        const staleTransport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
          requestInit: { headers: { "x-kontrol-worker-token": staleSourceToken } },
        });
        try {
          await staleClient.connect(staleTransport);
          const probe = await staleClient.callTool({
            name: "post_agent_message",
            arguments: { sessionId: workSessionId, kind: "note", title: "stale source", body: "must fail" },
          });
          staleSourceRejected = Boolean((probe as { isError?: boolean }).isError);
        } catch {
          staleSourceRejected = true;
        } finally {
          await staleClient.close().catch(() => undefined);
        }
      }
    } finally {
      dbHandoff.close();
    }
    if (!contextPacketShaVerified || !staleSourceRejected || !noSecondSourceAttempt) {
      throw new Error(
        `Handoff qualification failed isolation verification (contextPacketShaVerified=${contextPacketShaVerified}, staleSourceRejected=${staleSourceRejected}, noSecondSourceAttempt=${noSecondSourceAttempt})`,
      );
    }

    const subjectFp = deriveHandoffSubjectFingerprint({
      buildId: serverId.buildId,
      sourceAgentId: String(sourceExec.agentId),
      sourceAgentGeneration: typeof sourceExec.adapterGeneration === "string" ? sourceExec.adapterGeneration : undefined,
      sourceRuntimeGeneration: typeof sourceExec.runtimeGeneration === "string" ? sourceExec.runtimeGeneration : undefined,
      sourceProvider: typeof sourceExec.provider === "string" ? sourceExec.provider : undefined,
      sourceModel: typeof sourceExec.model === "string" ? sourceExec.model : undefined,
      sourceProviderConfigSha256: typeof sourceExec.providerConfigSha256 === "string" ? sourceExec.providerConfigSha256 : undefined,
      destinationAgentId: String(destExec.agentId),
      destinationAgentGeneration: typeof destExec.adapterGeneration === "string" ? destExec.adapterGeneration : undefined,
      destinationRuntimeGeneration: typeof destExec.runtimeGeneration === "string" ? destExec.runtimeGeneration : undefined,
      destinationProvider: typeof destExec.provider === "string" ? destExec.provider : undefined,
      destinationModel: typeof destExec.model === "string" ? destExec.model : undefined,
      destinationProviderConfigSha256: typeof destExec.providerConfigSha256 === "string" ? destExec.providerConfigSha256 : undefined,
      handoffContractVersion: "v1",
    });
    const receiptPath = join(config.stateDir, "qualification", "worker-handoff-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    writeFileSync(receiptPath, `${JSON.stringify({
      kind: "worker_handoff",
      buildId: serverId.buildId,
      serverVersion: serverId.serverVersion,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      subjectFingerprint: subjectFp,
      status: "passed",
      workspaceSessionId: workspaceId,
      workSessionId,
      agentId: destExec.agentId,
      agentName: destExec.agentName,
      agentGeneration: destExec.adapterGeneration,
      provider: destExec.provider,
      model: destExec.model,
      providerConfigSha256: destExec.providerConfigSha256,
      evidence: {
        workSessionId,
        sourceAgentId: sourceExec.agentId,
        sourceAgentGeneration: sourceExec.adapterGeneration,
        sourceRuntimeGeneration: sourceExec.runtimeGeneration,
        sourceProvider: sourceExec.provider,
        sourceModel: sourceExec.model,
        sourceProviderConfigSha256: sourceExec.providerConfigSha256,
        sourceExecutionIdentitySha256: sourceExec.executionIdentitySha256,
        destinationAgentId: destExec.agentId,
        destinationAgentGeneration: destExec.adapterGeneration,
        destinationRuntimeGeneration: destExec.runtimeGeneration,
        destinationProvider: destExec.provider,
        destinationModel: destExec.model,
        destinationProviderConfigSha256: destExec.providerConfigSha256,
        destinationExecutionIdentitySha256: destExec.executionIdentitySha256,
        handoffContractVersion: "v1",
        committed: true,
        sourceNonceVerified,
        noSecondSourceAttempt,
        firstSubmissionProducerAttempt,
        secondSubmissionProducerAttempt,
        contextPacketShaVerified,
        staleSourceRejected,
        firstSubmissionId: first.sub.submissionId,
        secondSubmissionId: second.sub.submissionId,
        destinationSubmissionId: second.sub.submissionId,
        handoffTransfer,
      },
    }, null, 2)}\n`, { mode: 0o600 });
    return importQualificationReceipt(receiptPath, { strict: true });
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    let cleanupErr: unknown;
    try {
      await cleanupQualificationWorkSession({
        client,
        budget,
        stateDir: config.stateDir,
        workSessionId: qualificationWorkSessionId,
        label: "handoff",
      });
    } catch (err) {
      cleanupErr = err;
    } finally {
      await client.close().catch(() => undefined);
      ws.cleanup();
    }
    if (cleanupErr && !primaryError) {
      throw cleanupErr;
    }
  }
}
