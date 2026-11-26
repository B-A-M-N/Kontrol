/**
 * Live `kontrol qualify native-surface` workflow and probe/response helpers.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { inspectDatabase, openDatabase } from "../../../db/client.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy } from "../deadline-policy.js";
import {
  HOST_ACTION_SCHEMA_VERSION,
  NATIVE_SURFACE_CAPABILITY,
  NATIVE_SURFACE_DISPATCH_TOOL,
  NATIVE_SURFACE_PROTOCOL_VERSION,
  SURFACE_ACTION_SCHEMA_VERSION,
  type NativeSurfaceAction,
} from "../../../native-surface/types.js";
import { NativeSurfaceStore } from "../../../native-surface/projector.js";
import { deriveNativeSurfaceSubjectFingerprint } from "../../../qualification/runtime-qualification.js";
import {
  callMcpTool,
  fetchLiveServerIdentity,
  flagValue,
  loadQualificationConfig,
  sleep,
  createBudgetedMcpCaller,
} from "../context.js";
import {
  cleanupQualificationWorkSession,
  TERMINAL_QUALIFICATION_SESSION_STATUSES,
} from "../lifecycle.js";
import { importQualificationReceipt } from "../receipt-import.js";

/**
 * Construct a real terminal-control sanitization probe containing actual ESC
 * (0x1b), BEL (0x07), and 8-bit CSI (0x9b) control characters (NOT literal
 * `\u001b` text) for live native-surface qualification.
 */
export function buildNativeSurfaceSanitizationProbe(sentinel: string): string {
  return `\x1b[31m${sentinel}\x1b]52;c;ZGF0YQ==\x07\u009b2J clean`;
}

export function classifyNativeSurfaceBashApprovalResponse(res: unknown): {
  ok: true;
  approvalId: string;
} | {
  ok: false;
  category:
    | "workspace_lease_conflict"
    | "workspace_lease_lost"
    | "workspace_binding_denied"
    | "checkpoint_unavailable"
    | "policy_denied"
    | "allowed_without_approval"
    | "tool_or_schema_error";
  message: string;
} {
  const obj = (res && typeof res === "object" ? res : {}) as {
    isError?: boolean;
    content?: Array<{ text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
  const sc = (obj.structuredContent ?? {}) as Record<string, unknown>;
  const status = typeof sc.status === "string" ? sc.status : undefined;
  const approvalId = typeof sc.approvalId === "string" && sc.approvalId.trim().length > 0 ? sc.approvalId.trim() : undefined;
  const boundedText = (obj.content ?? [])
    .map((item) => (typeof item?.text === "string" ? item.text : ""))
    .filter(Boolean)
    .join(" ")
    .slice(0, 240);

  if (status === "approval_required" && approvalId) {
    return { ok: true, approvalId };
  }
  if (status === "workspace_lease_conflict") {
    return {
      ok: false,
      category: "workspace_lease_conflict",
      message: `bash failed with workspace_lease_conflict (qualifier sequencing/cleanup bug: a delegated work session still holds the checkout modify lease): ${boundedText || "lease conflict"}`,
    };
  }
  if (status === "workspace_lease_lost") {
    return {
      ok: false,
      category: "workspace_lease_lost",
      message: `bash failed with workspace_lease_lost: ${boundedText || "lease lost"}`,
    };
  }
  if (status === "workspace_binding_denied") {
    return {
      ok: false,
      category: "workspace_binding_denied",
      message: `bash failed with workspace_binding_denied: ${boundedText || "binding denied"}`,
    };
  }
  if (status === "checkpoint_unavailable") {
    return {
      ok: false,
      category: "checkpoint_unavailable",
      message: `bash failed with checkpoint_unavailable (checkpoint prerequisite failure): ${boundedText || "checkpoint unavailable"}`,
    };
  }
  if (status === "policy_denied") {
    return {
      ok: false,
      category: "policy_denied",
      message: `bash failed with policy_denied (configured policy incompatible with approval test): ${boundedText || "policy denied"}`,
    };
  }
  if (obj.isError) {
    return {
      ok: false,
      category: "tool_or_schema_error",
      message: `bash returned tool/schema error (isError=true, status=${String(status ?? "missing")}): ${boundedText || "unknown tool error"}`,
    };
  }
  return {
    ok: false,
    category: "allowed_without_approval",
    message: `bash executed without returning approval_required (policy is allow or covered by an existing grant; status=${String(status ?? "completed")}): ${boundedText || "command allowed"}`,
  };
}

export async function runQualifyNativeSurface(args: string[]): Promise<Record<string, unknown>> {
  const workspacePath = resolve(flagValue(args, "--workspace") ?? process.env.KONTROL_UAT_WORKSPACE ?? ".kontrol-uat");
  const agentName = flagValue(args, "--agent") ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT ?? "hermes-agent";
  const budget = createQualificationRunBudget(resolveQualificationDeadlinePolicy(args));
  const callBudgeted = createBudgetedMcpCaller(budget);
  const config = loadQualificationConfig();
  const reviewerSecret = process.env.KONTROL_ACP_REVIEWER_SECRET || config.acpReviewerSecret;
  if (!reviewerSecret) throw new Error("KONTROL_ACP_REVIEWER_SECRET is required for live native-surface qualification.");
  const mcpUrl = process.env.KONTROL_UAT_URL ?? `http://127.0.0.1:${config.port}/mcp`;

  const makeClient = async (instanceId: string, withNativeSurface: boolean) => {
    const client = new Client(
      { name: `kontrol-qualify-ns-${instanceId}`, version: "1.0.0" },
      withNativeSurface
        ? {
            capabilities: {
              extensions: {
                [NATIVE_SURFACE_CAPABILITY]: { version: NATIVE_SURFACE_PROTOCOL_VERSION },
              },
            } as Record<string, unknown>,
          }
        : undefined,
    );
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: {
        headers: {
          "x-kontrol-reviewer-token": reviewerSecret,
          "x-kontrol-client-instance": instanceId,
          ...(process.env.KONTROL_TUNNEL_TOKEN ? { authorization: `Bearer ${process.env.KONTROL_TUNNEL_TOKEN}` } : {}),
        },
      },
    });
    await client.connect(transport);
    return client;
  };

  const clientA = await makeClient(`qualify-ns-a-${Date.now()}`, true);
  const clientB = await makeClient(`qualify-ns-b-${Date.now()}`, false);
  let qualificationWorkSessionId: string | undefined;
  let primaryError: unknown;
  try {
    const [toolsA, toolsB] = await Promise.all([clientA.listTools(), clientB.listTools()]);
    if (!toolsA.tools.some((t) => t.name === NATIVE_SURFACE_DISPATCH_TOOL)) {
      throw new Error(`Native-surface client A did not receive ${NATIVE_SURFACE_DISPATCH_TOOL}`);
    }
    if (toolsB.tools.some((t) => t.name === NATIVE_SURFACE_DISPATCH_TOOL)) {
      throw new Error(`Non-native client B unexpectedly received ${NATIVE_SURFACE_DISPATCH_TOOL}`);
    }

    const opened = await callBudgeted(clientA, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    const serverId = await fetchLiveServerIdentity(clientA, budget, workspaceId);

    const dispatched = await callBudgeted(clientA, "submit_to_coding_agent", {
      task: "Run these shell commands in a SINGLE shell call using the narrow worker-control CLI (`KONTROL_WORKER_CONTROL_FILE` and `KONTROL_MCP_URL` are already set in your environment): 1) `MSG_JSON=$(kontrol worker ask --kind clarification_request --title \"Native surface check\" --body \"Confirm native-surface check?\")` and extract `structuredContent.messageId` via node; 2) `REPLY_JSON=$(kontrol worker await-reply --message-id \"$MSG_ID\" --timeout-ms 120000)` and extract `structuredContent.replyId` and `structuredContent.replyRevision`; 3) `kontrol worker ack --reply-id \"$REPLY_ID\" --reply-revision \"$REPLY_REV\"`; then finish your turn immediately.",
      workspaceId,
      agentName,
      dispatchIntent: "required_delegate",
      completionPolicy: "agent_completion",
      qualificationKind: "native_surface_round_trip",
      clientMutationId: `qualify-ns-dispatch-${Date.now()}`,
    });
    const workSessionId = String(dispatched.workSessionId ?? "");
    if (!workSessionId) throw new Error("submit_to_coding_agent did not return workSessionId");
    qualificationWorkSessionId = workSessionId;

    let messageId: string | undefined;
    let execution: Record<string, unknown> | undefined;
    let snapRunId: string | undefined;
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      const snap = await callBudgeted(clientA, "get_work_session_snapshot", { sessionId: workSessionId });
      execution = snap.execution as Record<string, unknown> | undefined;
      if (typeof snap.runId === "string") snapRunId = snap.runId;
      const msgs = (snap.agentMessages as Array<Record<string, unknown>> | undefined) ?? [];
      const open = msgs.find((m) => m.status === "open");
      if (open && typeof open.messageId === "string") {
        messageId = open.messageId;
        break;
      }
      await sleep(2_000);
    }
    if (!messageId) throw new Error(`Worker did not post clarification message on ${workSessionId}`);

    const [eventsA, eventsB] = await Promise.all([
      callBudgeted(clientA, "await_work_session_events", { sessionId: workSessionId, afterSeq: 0, timeoutMs: 2_000 }),
      callBudgeted(clientB, "await_work_session_events", { sessionId: workSessionId, afterSeq: 0, timeoutMs: 2_000 }),
    ]);
    const actionsA = (eventsA.nativeSurfaceActions as NativeSurfaceAction[] | undefined) ?? [];
    if (actionsA.length === 0) throw new Error("Client A did not receive projected nativeSurfaceActions");
    if ("nativeSurfaceActions" in eventsB) throw new Error("Non-native client B unexpectedly received nativeSurfaceActions");
    const authoritativeAgentId = typeof execution?.agentId === "string" ? execution.agentId.trim() : "";
    if (!authoritativeAgentId) throw new Error("Live execution is missing authoritative agentId");
    let authoritativeRunId = typeof snapRunId === "string" && snapRunId.trim().length > 0
      ? snapRunId.trim()
      : typeof execution?.runId === "string" && execution.runId.trim().length > 0
        ? execution.runId.trim()
        : "";
    if (!authoritativeRunId) {
      const dbRun = openDatabase(config.stateDir);
      try {
        const runRow = dbRun.sqlite
          .prepare("select run_id from acp_runs where work_session_id = ? order by created_at desc limit 1")
          .get(workSessionId) as { run_id?: string } | undefined;
        authoritativeRunId = typeof runRow?.run_id === "string" ? runRow.run_id.trim() : "";
      } finally {
        dbRun.close();
      }
    }
    if (!authoritativeRunId) {
      throw new Error("Live execution is missing authoritative runId");
    }
    const authoritativeAction = actionsA.find((a) => {
      const payload = (a.payload ?? {}) as Record<string, unknown>;
      const actionAgentId = typeof payload.agentId === "string" ? payload.agentId : undefined;
      const actionRunId = typeof payload.runId === "string" ? payload.runId : undefined;
      if (actionAgentId !== authoritativeAgentId) return false;
      if (actionRunId !== authoritativeRunId) return false;
      return true;
    });
    if (!authoritativeAction) {
      throw new Error(
        `No projected nativeSurfaceAction carried both authoritative payload.agentId=${authoritativeAgentId} and payload.runId=${authoritativeRunId}`,
      );
    }

    const ESC = "\x1b";
    const BEL = "\x07";
    const CSI8 = "\u009b";
    const sanitizeSentinel = `ns-sanitize-${Date.now()}`;
    const rawControlNote = buildNativeSurfaceSanitizationProbe(sanitizeSentinel);
    const lastCursorBeforeNote = typeof eventsA.nextSeq === "number"
      ? eventsA.nextSeq
      : typeof eventsA.lastSeq === "number"
        ? eventsA.lastSeq
        : 0;
    await callBudgeted(clientA, NATIVE_SURFACE_DISPATCH_TOOL, {
      hostAction: {
        action: "kontrol.reviewer.note",
        text: rawControlNote,
      },
      workSessionId,
      workspaceId,
      clientMutationId: `qualify-ns-sanitize-${Date.now()}`,
    });
    const noteEvents = await callBudgeted(clientA, "await_work_session_events", {
      sessionId: workSessionId,
      afterSeq: lastCursorBeforeNote,
      timeoutMs: 2_000,
    });
    const noteActions = (noteEvents.nativeSurfaceActions as NativeSurfaceAction[] | undefined) ?? [];
    const projectedNote = noteActions.find(
      (a) => a.action === "chat.append" && typeof a.payload.text === "string" && a.payload.text.includes(sanitizeSentinel),
    );
    if (!projectedNote || typeof projectedNote.payload.text !== "string") {
      throw new Error("Sanitization probe reviewer note was not projected as chat.append");
    }
    const sanitizedText = projectedNote.payload.text;
    if (
      sanitizedText.includes(ESC)
      || sanitizedText.includes(BEL)
      || sanitizedText.includes(CSI8)
      || sanitizedText.includes("52;c;ZGF0YQ==")
      || !sanitizedText.includes(sanitizeSentinel)
      || !sanitizedText.includes("clean")
    ) {
      throw new Error(`Projected nativeSurfaceAction failed terminal sanitization check: ${JSON.stringify(sanitizedText)}`);
    }

    const replyRes = await callBudgeted(clientA, NATIVE_SURFACE_DISPATCH_TOOL, {
      hostAction: {
        action: "kontrol.message.reply",
        agent: agentName,
        text: "Confirmed native-surface round-trip.",
        messageId,
      },
      workSessionId,
      workspaceId,
      clientMutationId: `qualify-ns-reply-${Date.now()}`,
    });
    const replyId = String(replyRes.replyId ?? "");
    if (!replyId) throw new Error("kontrol.message.reply did not return replyId");

    let acked = false;
    const ackDeadline = budget.phaseDeadlineMs("execution");
    while (budget.nowMs() < ackDeadline) {
      budget.assertNotExpired("execution");
      const snap = await callBudgeted(clientA, "get_work_session_snapshot", { sessionId: workSessionId }, { phase: "execution" });
      const msgs = (snap.agentMessages as Array<Record<string, unknown>> | undefined) ?? [];
      if (msgs.find((m) => m.messageId === messageId)?.replyStatus === "acknowledged") {
        acked = true;
        break;
      }
      await sleep(2_000);
    }
    if (!acked) throw new Error(`Worker did not acknowledge native-surface reply ${replyId}`);

    const dbReply = openDatabase(config.stateDir);
    let replyRow: { acknowledged_run_id?: string | null; acknowledged_attempt?: number | null; acknowledged_at?: string | null } | undefined;
    try {
      replyRow = dbReply.sqlite.prepare(
        "select acknowledged_run_id, acknowledged_attempt, acknowledged_at from agent_message_replies where id = ? and work_session_id = ? limit 1",
      ).get(replyId, workSessionId) as typeof replyRow;
    } finally {
      dbReply.close();
    }
    if (!replyRow?.acknowledged_run_id || !Number.isInteger(replyRow.acknowledged_attempt) || !replyRow.acknowledged_at) {
      throw new Error(`Reply ${replyId} is missing durable worker acknowledgement metadata`);
    }

    const deadlinePolicy = resolveQualificationDeadlinePolicy(args);
    const completionDeadline = Date.now() + deadlinePolicy.executionMs;
    let leaseReleasedAfterWorker = false;
    let observedPostCompletionStatus: string | undefined;
    let observedRemainingLease = false;
    while (Date.now() < completionDeadline) {
      const dbLease = inspectDatabase(config.stateDir);
      try {
        const ws = dbLease.sqlite
          .prepare("select status from work_sessions where id = ? limit 1")
          .get(workSessionId) as { status?: string } | undefined;
        const lease = dbLease.sqlite
          .prepare("select workspace_session_id from workspace_leases where work_session_id = ? limit 1")
          .get(workSessionId) as { workspace_session_id?: string } | undefined;
        observedPostCompletionStatus = ws?.status;
        observedRemainingLease = Boolean(lease);
        if (!lease && ws?.status && TERMINAL_QUALIFICATION_SESSION_STATUSES.has(ws.status)) {
          leaseReleasedAfterWorker = true;
          break;
        }
      } finally {
        dbLease.close();
      }
      await sleep(1_000);
    }
    if (!leaseReleasedAfterWorker) {
      throw new Error(
        `agent_completion work session ${workSessionId} did not naturally reach terminal status and release its workspace modify lease within 240s after worker acknowledgement (status=${String(observedPostCompletionStatus ?? "missing")}, leaseStillHeld=${observedRemainingLease})`,
      );
    }

    let workspaceCursorBeforeApproval = 0;
    const dbCursor = openDatabase(config.stateDir);
    try {
      const maxRow = dbCursor.sqlite
        .prepare("select max(seq) as m from event_log")
        .get() as { m?: number | null } | undefined;
      workspaceCursorBeforeApproval = typeof maxRow?.m === "number" && maxRow.m > 0 ? maxRow.m : 0;
    } finally {
      dbCursor.close();
    }

    const approvalProbe = `kontrol-native-surface-policy-${Date.now()}`;
    const approvalCommand = `printf '%s\\n' '${approvalProbe}'`;
    const effectivePolicy = await callBudgeted(clientA, "describe_effective_policy", {
      workspaceId,
      tool: "bash",
      command: approvalCommand,
    });
    const matchedRule = (effectivePolicy.matchedRule ?? {}) as Record<string, unknown>;
    if (
      effectivePolicy.decision !== "approval_required"
      || matchedRule.approvalKey !== "tool:bash"
      || effectivePolicy.grant !== null
    ) {
      throw new Error(
        `describe_effective_policy preflight indicates bash will not require approval (decision=${String(effectivePolicy.decision)}, approvalKey=${String(matchedRule.approvalKey)}, grant=${JSON.stringify(effectivePolicy.grant ?? null)})`,
      );
    }

    const askRes = await clientA.callTool({
      name: "bash",
      arguments: { workspaceId, command: approvalCommand },
    });
    const classifiedBash = classifyNativeSurfaceBashApprovalResponse(askRes);
    if (!classifiedBash.ok) {
      throw new Error(classifiedBash.message);
    }
    const approvalId = classifiedBash.approvalId;
    const wsPoll = await callBudgeted(clientA, "await_workspace_events", {
      workspaceId,
      afterSeq: workspaceCursorBeforeApproval,
      timeoutMs: 0,
    });
    const openApproval = ((wsPoll.nativeSurfaceActions as NativeSurfaceAction[] | undefined) ?? [])
      .find((a) => a.action === "approval.open" && a.payload.approvalId === approvalId);
    if (!openApproval) throw new Error(`approval.open was not projected for ${approvalId}`);
    const pres = openApproval.payload.presentation as {
      workspaceId?: string;
      reviewerContextId?: string;
      deliveryCorrelationId?: string;
    } | undefined;
    if (!pres?.workspaceId || !pres.reviewerContextId || !pres.deliveryCorrelationId) {
      throw new Error(`approval.open for ${approvalId} is missing presentation metadata`);
    }
    const presented = await callBudgeted(clientA, NATIVE_SURFACE_DISPATCH_TOOL, {
      hostAction: {
        action: "kontrol.approval.present",
        approvalId,
        workspaceId: pres.workspaceId,
        reviewerContextId: pres.reviewerContextId,
        uiGeneration: "qualify-native-surface-v1",
        deliveryCorrelationId: pres.deliveryCorrelationId,
      },
      workspaceId,
    });
    const presCorrId = String((presented.presentation as Record<string, unknown> | undefined)?.presentationCorrelationId ?? "");
    if (!presCorrId) throw new Error("kontrol.approval.present did not return presentationCorrelationId");
    await callBudgeted(clientA, NATIVE_SURFACE_DISPATCH_TOOL, {
      hostAction: {
        action: "kontrol.approval.acknowledge",
        approvalId,
        workspaceId: pres.workspaceId,
        reviewerContextId: pres.reviewerContextId,
        uiGeneration: "qualify-native-surface-v1",
        deliveryCorrelationId: pres.deliveryCorrelationId,
        presentationCorrelationId: presCorrId,
      },
      workspaceId,
    });
    await callBudgeted(clientA, NATIVE_SURFACE_DISPATCH_TOOL, {
      hostAction: {
        action: "tui.select_permission",
        agent: agentName,
        permissionId: approvalId,
        optionId: "approve",
        workspaceId: pres.workspaceId,
        uiGeneration: "qualify-native-surface-v1",
        deliveryCorrelationId: pres.deliveryCorrelationId,
        presentationCorrelationId: presCorrId,
      },
      workspaceId,
      clientMutationId: `qualify-ns-approve-${Date.now()}`,
    });
    const approvalStatusAfter = await callBudgeted(clientA, "get_approval_status", { approvalId });
    const effectiveApprovalStatus =
      (approvalStatusAfter.approval as Record<string, unknown> | undefined)?.status
      ?? approvalStatusAfter.status;
    if (effectiveApprovalStatus !== "approved") {
      throw new Error(
        `Approval ${approvalId} did not commit to approved status after tui.select_permission (status=${String(effectiveApprovalStatus ?? "missing")})`,
      );
    }

    const clientA2 = await makeClient(`qualify-ns-a2-${Date.now()}`, true);
    try {
      const replay = await callBudgeted(clientA2, "await_work_session_events", { sessionId: workSessionId, afterSeq: 0, timeoutMs: 2_000 });
      const replayActions = (replay.nativeSurfaceActions as NativeSurfaceAction[] | undefined) ?? [];
      const store = new NativeSurfaceStore();
      store.applyMany(replayActions);
      const view = store.getSession(workSessionId);
      if (!view || view.messages.length === 0) {
        throw new Error("Cursor replay after reconnect did not recover native-surface session state");
      }
    } finally {
      await clientA2.close().catch(() => undefined);
    }

    const subjectFp = deriveNativeSurfaceSubjectFingerprint({
      buildId: serverId.buildId,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      protocolVersion: NATIVE_SURFACE_PROTOCOL_VERSION,
      surfaceActionSchemaVersion: SURFACE_ACTION_SCHEMA_VERSION,
      hostActionSchemaVersion: HOST_ACTION_SCHEMA_VERSION,
    });
    const receiptPath = join(config.stateDir, "qualification", "native-surface-round-trip-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    writeFileSync(receiptPath, `${JSON.stringify({
      kind: "native_surface_round_trip",
      buildId: serverId.buildId,
      serverVersion: serverId.serverVersion,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      subjectFingerprint: subjectFp,
      status: "passed",
      workspaceSessionId: workspaceId,
      workSessionId,
      agentId: authoritativeAgentId,
      agentName: typeof execution?.agentName === "string" ? execution.agentName : agentName,
      evidence: {
        capabilityNegotiated: true,
        protocolVersion: NATIVE_SURFACE_PROTOCOL_VERSION,
        adapterEventProjected: true,
        adapterEventSource: "live_adapter",
        agentId: authoritativeAgentId,
        agentName: typeof execution?.agentName === "string" ? execution.agentName : agentName,
        agentIdentityAuthoritative: true,
        sanitizationVerified: true,
        approvalLifecycle: {
          approvalId,
          sawPresented: true,
          sawAcknowledged: true,
          decisionCommitted: true,
        },
        hostReplyAccepted: true,
        hostReplyDelivered: true,
        hostReplyAcknowledged: true,
        replyId,
        replyMessageId: messageId,
        acknowledgedRunId: replyRow.acknowledged_run_id,
        acknowledgedAttempt: replyRow.acknowledged_attempt,
        acknowledgedAt: replyRow.acknowledged_at,
        nonNativeClientIsolated: true,
        cursorReplayRecovered: true,
        naturalAgentCompletionVerified: true,
        postCompletionStatus: observedPostCompletionStatus,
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
        client: clientA,
        stateDir: config.stateDir,
        workSessionId: qualificationWorkSessionId,
        label: "native-surface",
      });
    } catch (err) {
      cleanupErr = err;
    } finally {
      await clientA.close().catch(() => undefined);
      await clientB.close().catch(() => undefined);
    }
    if (cleanupErr && !primaryError) {
      throw cleanupErr;
    }
  }
}
