/**
 * Live `kontrol qualify agent-message` workflow.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { openDatabase } from "../../../db/client.js";
import { deriveAgentSubjectFingerprint } from "../../../qualification/runtime-qualification.js";
import { callMcpTool, connectReviewerMcp, fetchLiveServerIdentity, flagValue, sleep, createBudgetedMcpCaller } from "../context.js";
import { cleanupQualificationWorkSession } from "../lifecycle.js";
import { importQualificationReceipt } from "../receipt-import.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy } from "../deadline-policy.js";

export async function runQualifyAgentMessage(args: string[]): Promise<Record<string, unknown>> {
  const budget = createQualificationRunBudget(resolveQualificationDeadlinePolicy(args));
  const callBudgeted = createBudgetedMcpCaller(budget);
  const workspacePath = resolve(flagValue(args, "--workspace") ?? process.env.KONTROL_UAT_WORKSPACE ?? ".kontrol-uat");
  const agentName = flagValue(args, "--agent") ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT ?? "hermes-agent";
  const { client, config } = await connectReviewerMcp(budget);
  const createdSessionIds: string[] = [];
  let primaryError: unknown;

  try {
    const opened = await callBudgeted(client, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    const serverId = await fetchLiveServerIdentity(client, budget, workspaceId);

    const dispatched = await callBudgeted(client, "submit_to_coding_agent", {
      task: "Run these shell commands in a SINGLE shell call using the narrow worker-control CLI (`KONTROL_WORKER_CONTROL_FILE` and `KONTROL_MCP_URL` are already set in your environment): 1) `MSG_JSON=$(kontrol worker ask --kind clarification_request --title \"Target environment\" --body \"Which environment should we target?\")` and extract `structuredContent.messageId` via node; 2) `REPLY_JSON=$(kontrol worker await-reply --message-id \"$MSG_ID\" --timeout-ms 120000)` and extract `structuredContent.replyId` and `structuredContent.replyRevision`; 3) `kontrol worker ack --reply-id \"$REPLY_ID\" --reply-revision \"$REPLY_REV\"`; then finish your turn immediately.",
      workspaceId,
      agentName,
      dispatchIntent: "required_delegate",
      completionPolicy: "agent_completion",
      qualificationKind: "agent_message_round_trip",
      clientMutationId: `qualify-msg-${Date.now()}`,
    });
    const workSessionId = String(dispatched.workSessionId ?? "");
    if (workSessionId) createdSessionIds.push(workSessionId);

    const deadline = Date.now() + 300_000;
    let messageId: string | undefined;
    let postedAt: string | undefined;
    let execution: Record<string, unknown> | undefined;
    while (Date.now() < deadline) {
      const snap = await callBudgeted(client, "get_work_session_snapshot", { sessionId: workSessionId });
      execution = snap.execution as Record<string, unknown> | undefined;
      const msgs = (snap.agentMessages as Array<Record<string, unknown>> | undefined) ?? [];
      const open = msgs.find((m) => m.status === "open");
      if (open && typeof open.messageId === "string") {
        messageId = open.messageId;
        postedAt = typeof open.createdAt === "string" ? open.createdAt : new Date().toISOString();
        break;
      }
      await sleep(2_000);
    }
    if (!messageId) throw new Error(`Worker did not post an agent message on ${workSessionId}`);

    const resolved = await callBudgeted(client, "resolve_agent_message", {
      sessionId: workSessionId,
      messageId,
      reply: "Use staging.",
      clientMutationId: `qualify-msg-reply-${Date.now()}`,
    });
    const replyId = typeof resolved.replyId === "string" ? resolved.replyId : "";
    if (!replyId) throw new Error("resolve_agent_message did not return a durable replyId");

    const ackDeadline = Date.now() + 600_000;
    let acknowledged = false;
    while (Date.now() < ackDeadline) {
      const snap = await callBudgeted(client, "get_work_session_snapshot", { sessionId: workSessionId });
      execution = (snap.execution as Record<string, unknown> | undefined) ?? execution;
      const msgs = (snap.agentMessages as Array<Record<string, unknown>> | undefined) ?? [];
      const target = msgs.find((m) => m.messageId === messageId);
      if (target?.replyStatus === "acknowledged") {
        acknowledged = true;
        break;
      }
      await sleep(2_000);
    }
    if (!acknowledged) throw new Error(`Worker did not acknowledge reply ${replyId}`);

    const dbReply = openDatabase(config.stateDir);
    let replyRow: {
      status?: string;
      created_at?: string;
      delivery_dispatch_idempotency_key?: string | null;
      delivery_run_id?: string | null;
      delivery_attempt_number?: number | null;
      delivery_remote_run_id?: string | null;
      acknowledged_at?: string | null;
      acknowledged_run_id?: string | null;
      acknowledged_attempt?: number | null;
      acknowledged_actor_id?: string | null;
    } | undefined;
    let authoritativeRun: { run_id?: string; attempt_number?: number } | undefined;
    try {
      replyRow = dbReply.sqlite.prepare(`
        select status, created_at,
               delivery_dispatch_idempotency_key, delivery_run_id,
               delivery_attempt_number, delivery_remote_run_id,
               acknowledged_at, acknowledged_run_id, acknowledged_attempt, acknowledged_actor_id
          from agent_message_replies
         where id = ? and work_session_id = ?
         limit 1
      `).get(replyId, workSessionId) as typeof replyRow;
      authoritativeRun = dbReply.sqlite.prepare(
        "select run_id, attempt_number from acp_runs where work_session_id = ? order by created_at desc limit 1",
      ).get(workSessionId) as typeof authoritativeRun;
    } finally {
      dbReply.close();
    }

    if (!replyRow || replyRow.status !== "acknowledged" || !replyRow.acknowledged_at) {
      throw new Error(`Durable agent_message_replies row for ${replyId} is not acknowledged (status=${String(replyRow?.status ?? "missing")})`);
    }
    if (!replyRow.acknowledged_run_id || !Number.isInteger(replyRow.acknowledged_attempt)) {
      throw new Error(`Durable reply ${replyId} is missing acknowledged_run_id or acknowledged_attempt`);
    }
    if (authoritativeRun?.run_id && replyRow.acknowledged_run_id !== authoritativeRun.run_id) {
      throw new Error(`Reply ${replyId} acknowledged_run_id (${replyRow.acknowledged_run_id}) does not match authoritative run (${authoritativeRun.run_id})`);
    }
    if (Number.isInteger(authoritativeRun?.attempt_number) && replyRow.acknowledged_attempt !== authoritativeRun?.attempt_number) {
      throw new Error(`Reply ${replyId} acknowledged_attempt (${replyRow.acknowledged_attempt}) does not match authoritative attempt (${authoritativeRun?.attempt_number})`);
    }
    await cleanupQualificationWorkSession({
      client,
      budget,
      stateDir: config.stateDir,
      workSessionId,
      label: "agent-message-phase-1",
    });

    const authoritativeExecAgentId = typeof execution?.agentId === "string" ? execution.agentId.trim() : "";
    if (!authoritativeExecAgentId) {
      throw new Error("Live execution is missing authoritative agentId; refusing display-name fallback for qualification.");
    }
    let targetAdvertisesSleepingResume = Array.isArray(execution?.capabilities)
      && (execution.capabilities as unknown[]).includes("native-reply-resume");
    if (!targetAdvertisesSleepingResume) {
      const dbCaps = openDatabase(config.stateDir);
      try {
        const regRow = dbCaps.sqlite
          .prepare("select capabilities_json from agent_registry where id = ? limit 1")
          .get(authoritativeExecAgentId) as { capabilities_json?: string | null } | undefined;
        if (regRow?.capabilities_json) {
          const parsedCaps = JSON.parse(regRow.capabilities_json) as unknown;
          if (Array.isArray(parsedCaps) && parsedCaps.includes("native-reply-resume")) {
            targetAdvertisesSleepingResume = true;
          }
        }
      } catch {
        // Ignore malformed capability JSON; explicit --with-sleeping-resume still runs.
      } finally {
        dbCaps.close();
      }
    }

    let sleepingResumeEvidence: Record<string, unknown> | undefined;
    if (targetAdvertisesSleepingResume || args.includes("--with-sleeping-resume")) {
      const sleepDispatched = await callBudgeted(client, "submit_to_coding_agent", {
        task: "Run this shell command using the narrow worker-control CLI (`KONTROL_WORKER_CONTROL_FILE` and `KONTROL_MCP_URL` are already set in your environment): on attempt 1, run `kontrol worker ask --kind clarification_request --resume-on-reply --title \"Sleeping resume region\" --body \"Which region for sleeping resume?\"`, then exit your turn immediately without running `kontrol worker await-reply` so ReplyDispatcher resumes you on attempt 2. When resumed on attempt 2 with the reviewer reply ID and revision in the continuation prompt, run `kontrol worker ack --reply-id <replyId> --reply-revision <replyRevision>` and finish your turn.",
        workspaceId,
        agentName,
        dispatchIntent: "required_delegate",
        completionPolicy: "agent_completion",
        qualificationKind: "agent_message_round_trip",
        clientMutationId: `qualify-msg-sleep-${Date.now()}`,
      });
      const sleepSessionId = String(sleepDispatched.workSessionId ?? "");
      if (sleepSessionId) createdSessionIds.push(sleepSessionId);
      let sleepMsgId: string | undefined;
      let originalAttempt = 1;
      const sleepDeadline = Date.now() + 300_000;
      while (Date.now() < sleepDeadline) {
        const snap = await callBudgeted(client, "get_work_session_snapshot", { sessionId: sleepSessionId });
        const msgs = (snap.agentMessages as Array<Record<string, unknown>> | undefined) ?? [];
        const open = msgs.find((m) => m.status === "open");
        if (open && typeof open.messageId === "string") {
          sleepMsgId = open.messageId;
          break;
        }
        await sleep(2_000);
      }
      if (!sleepMsgId) throw new Error(`Sleeping-resume worker did not post a clarification on ${sleepSessionId}`);

      const sleepResolved = await callBudgeted(client, "resolve_agent_message", {
        sessionId: sleepSessionId,
        messageId: sleepMsgId,
        reply: "Use us-central1.",
        clientMutationId: `qualify-msg-sleep-reply-${Date.now()}`,
      });
      const sleepReplyId = typeof sleepResolved.replyId === "string" ? sleepResolved.replyId : "";
      if (!sleepReplyId) throw new Error("resolve_agent_message did not return replyId for sleeping-resume phase");

      let sleepAcked = false;
      const sleepAckDeadline = Date.now() + 240_000;
      while (Date.now() < sleepAckDeadline) {
        const snap = await callBudgeted(client, "get_work_session_snapshot", { sessionId: sleepSessionId });
        const msgs = (snap.agentMessages as Array<Record<string, unknown>> | undefined) ?? [];
        const target = msgs.find((m) => m.messageId === sleepMsgId);
        if (target?.replyStatus === "acknowledged") {
          sleepAcked = true;
          break;
        }
        await sleep(2_000);
      }
      if (!sleepAcked) throw new Error(`Sleeping-resume worker did not acknowledge reply ${sleepReplyId}`);
      await cleanupQualificationWorkSession({
        client,
        budget,
        stateDir: config.stateDir,
        workSessionId: sleepSessionId,
        label: "agent-message-phase-2",
      });

      const dbSleep = openDatabase(config.stateDir);
      try {
        const srRow = dbSleep.sqlite.prepare(`
          select delivery_dispatch_idempotency_key, delivery_run_id, delivery_attempt_number,
                 delivery_remote_run_id, acknowledged_run_id, acknowledged_attempt, acknowledged_at
            from agent_message_replies
           where id = ? and work_session_id = ?
           limit 1
        `).get(sleepReplyId, sleepSessionId) as {
          delivery_dispatch_idempotency_key?: string | null;
          delivery_run_id?: string | null;
          delivery_attempt_number?: number | null;
          delivery_remote_run_id?: string | null;
          acknowledged_run_id?: string | null;
          acknowledged_attempt?: number | null;
          acknowledged_at?: string | null;
        } | undefined;
        const attempts = srRow?.delivery_run_id
          ? (dbSleep.sqlite.prepare(
              "select attempt_number, agent_id, dispatch_idempotency_key, status from acp_run_dispatch_attempts where run_id = ? order by attempt_number asc",
            ).all(srRow.delivery_run_id) as Array<{
              attempt_number: number;
              agent_id?: string | null;
              dispatch_idempotency_key?: string | null;
              status?: string | null;
            }>)
          : [];
        const matchingKeyCount = attempts.filter((a) => a.dispatch_idempotency_key === srRow?.delivery_dispatch_idempotency_key).length;
        originalAttempt = attempts[0]?.attempt_number ?? 1;
        const postOriginalAttempts = attempts.filter((a) => a.attempt_number > originalAttempt);
        const acceptedPostOriginalAttempts = postOriginalAttempts.filter((a) => a.status === "accepted");
        const resumeAttemptRow = acceptedPostOriginalAttempts[0] ?? postOriginalAttempts[0];
        const destAgentId = resumeAttemptRow?.agent_id ?? undefined;
        const resumedAttempt = srRow?.acknowledged_attempt ?? (srRow?.delivery_attempt_number ?? 0);
        const noDuplicateAttempt =
          matchingKeyCount === 1
          && postOriginalAttempts.length === 1
          && acceptedPostOriginalAttempts.length === 1
          && resumedAttempt === originalAttempt + 1
          && resumeAttemptRow?.attempt_number === resumedAttempt
          && resumeAttemptRow?.dispatch_idempotency_key === srRow?.delivery_dispatch_idempotency_key
          && destAgentId === authoritativeExecAgentId;
        if (!srRow?.delivery_dispatch_idempotency_key || !srRow.delivery_run_id || !destAgentId || !noDuplicateAttempt) {
          throw new Error(
            `Sleeping-resume phase failed strict single-resume state machine check (original=${originalAttempt}, resumed=${resumedAttempt}, postAttempts=${postOriginalAttempts.length}, acceptedPost=${acceptedPostOriginalAttempts.length}, matchingKey=${matchingKeyCount})`,
          );
        }
        sleepingResumeEvidence = {
          workSessionId: sleepSessionId,
          messageId: sleepMsgId,
          replyId: sleepReplyId,
          originalAttempt,
          resumedAttempt,
          deliveryDispatchIdempotencyKey: srRow.delivery_dispatch_idempotency_key,
          deliveryRunId: srRow.delivery_run_id,
          ...(srRow.delivery_remote_run_id ? { deliveryRemoteRunId: srRow.delivery_remote_run_id } : {}),
          destinationAgentId: destAgentId,
          acknowledgedRunId: srRow.acknowledged_run_id ?? srRow.delivery_run_id,
          acknowledgedAttempt: resumedAttempt,
          ...(srRow.acknowledged_at ? { acknowledgedAt: srRow.acknowledged_at } : {}),
          noDuplicateAttempt,
        };
      } finally {
        dbSleep.close();
      }
    }

    const dbCliCheck = openDatabase(config.stateDir);
    try {
      for (const sid of createdSessionIds) {
        const rows = dbCliCheck.sqlite.prepare(
          "select payload from event_log where session_id = ? order by seq asc",
        ).all(sid) as Array<{ payload?: string | null }>;
        for (const row of rows) {
          if (row.payload && row.payload.includes("usage: kontrol worker ask|await-reply|ack")) {
            throw new Error(
              `Worker encountered 'usage: kontrol worker ask|await-reply|ack' CLI parser failure on session ${sid}; qualification requires direct advertised CLI execution without usage-error workarounds.`,
            );
          }
        }
      }
    } finally {
      dbCliCheck.close();
    }

    const subjectFp = deriveAgentSubjectFingerprint("agent_message_round_trip", {
      buildId: serverId.buildId,
      agentId: typeof execution?.agentId === "string" ? execution.agentId : undefined,
      agentGeneration: typeof execution?.adapterGeneration === "string" ? execution.adapterGeneration : undefined,
      runtimeGeneration: typeof execution?.runtimeGeneration === "string" ? execution.runtimeGeneration : undefined,
      provider: typeof execution?.provider === "string" ? execution.provider : undefined,
      model: typeof execution?.model === "string" ? execution.model : undefined,
      providerConfigSha256: typeof execution?.providerConfigSha256 === "string" ? execution.providerConfigSha256 : undefined,
    });
    const receiptPath = join(config.stateDir, "qualification", "agent-message-round-trip-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    writeFileSync(receiptPath, `${JSON.stringify({
      kind: "agent_message_round_trip",
      buildId: serverId.buildId,
      serverVersion: serverId.serverVersion,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      subjectFingerprint: subjectFp,
      status: "passed",
      workspaceSessionId: workspaceId,
      workSessionId,
      agentId: execution?.agentId,
      agentName: execution?.agentName,
      agentGeneration: execution?.adapterGeneration,
      provider: execution?.provider,
      model: execution?.model,
      providerConfigSha256: execution?.providerConfigSha256,
      evidence: {
        workSessionId,
        messageId,
        replyId,
        replyAcknowledged: true,
        postedAt,
        replyCommittedAt: replyRow.created_at,
        ...(replyRow.delivery_dispatch_idempotency_key ? { deliveryDispatchIdempotencyKey: replyRow.delivery_dispatch_idempotency_key } : {}),
        ...(replyRow.delivery_run_id ? { deliveryRunId: replyRow.delivery_run_id } : {}),
        ...(typeof replyRow.delivery_attempt_number === "number" ? { deliveryAttemptNumber: replyRow.delivery_attempt_number } : {}),
        ...(replyRow.delivery_remote_run_id ? { deliveryRemoteRunId: replyRow.delivery_remote_run_id } : {}),
        acknowledgedAt: replyRow.acknowledged_at,
        acknowledgedRunId: replyRow.acknowledged_run_id,
        acknowledgedAttempt: replyRow.acknowledged_attempt,
        ...(replyRow.acknowledged_actor_id ? { acknowledgedActorId: replyRow.acknowledged_actor_id } : {}),
        requiresSleepingResume: targetAdvertisesSleepingResume,
        ...(sleepingResumeEvidence ? { sleepingResume: sleepingResumeEvidence } : {}),
        execution,
      },
    }, null, 2)}\n`, { mode: 0o600 });
    return importQualificationReceipt(receiptPath, { strict: true });
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    let cleanupErr: unknown;
    try {
      for (const sid of createdSessionIds) {
        await cleanupQualificationWorkSession({
          client,
          stateDir: config.stateDir,
          workSessionId: sid,
          label: "agent-message",
        });
      }
    } catch (err) {
      cleanupErr = err;
    } finally {
      await client.close().catch(() => undefined);
    }
    if (cleanupErr && !primaryError) {
      throw cleanupErr;
    }
  }
}
