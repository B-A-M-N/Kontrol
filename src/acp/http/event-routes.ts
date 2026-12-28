/**
 * Adapter -> Kontrol lifecycle event ingestion (POST /runs/:run_id/events).
 *
 * Extracted verbatim from acp-server.ts's createAcpServer closure (P1
 * decomposition). Turns adapter events into durable work-session events, holds
 * the attempt-binding and terminal-monotonicity guards (P0 #7/#8), and serves
 * the blocking approval long-poll.
 */
import type { Router } from "express";
import { realpath } from "node:fs/promises";
import { initialReportDeliveryFields, serializeFinalAcpResult } from "../../acp-registry.js";
import { evaluateWorkSessionAuditCompletion } from "../../mission/audit-completeness.js";
import { verifyReadOnlyExecutionGrant } from "../../read-only-execution.mjs";
import type { ApprovalOption, ApprovalRequestManager } from "../../approval-requests.js";
import type { AcpContext, AcpRole } from "./context.js";
import { APPROVAL_WAIT_TIMEOUT_MS } from "./context.js";
import type { makeAuth } from "./auth.js";
import type { makeReviewBarrier } from "./review-barrier.js";
import { acpRunEventSchema } from "./schemas.js";
import { redactString } from "../../redaction.js";
import { requiresReviewerApproval } from "../../work-sessions/types.js";

function boundedDiagnosticTail(value: unknown, maxBytes = 4_000): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const redacted = redactString(value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, ""));
  const bytes = Buffer.from(redacted, "utf8");
  if (bytes.byteLength <= maxBytes) return redacted;
  return new TextDecoder().decode(bytes.subarray(-maxBytes)).replace(/^\uFFFD/, "");
}

function workerFailureEvidence(input: {
  payload?: Record<string, unknown>;
  eventId?: string;
  runId: string;
  attemptNumber: number;
}): {
  phase: "execution";
  category: string;
  reason?: string;
  exitCode?: number;
  signal?: string;
  sanitizedStderrTail?: string;
  eventId?: string;
  runId: string;
  attemptNumber: number;
} {
  const exitCode = input.payload?.exit_code;
  const signal = typeof input.payload?.signal === "string" ? boundedDiagnosticTail(input.payload.signal, 128) : undefined;
  const reason = boundedDiagnosticTail(input.payload?.error ?? input.payload?.message ?? input.payload?.reason);
  const category = reason && /timeout|timed out|deadman|run ceiling/i.test(reason) ? "timeout"
    : reason && /protocol_incomplete/i.test(reason) ? "protocol_failure"
      : signal ? "signal_termination"
        : typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode !== 0 ? "nonzero_exit"
          : "worker_failure";
  const stderr = boundedDiagnosticTail(input.payload?.stderr);
  return {
    phase: "execution",
    category,
    ...(reason ? { reason } : {}),
    ...(typeof exitCode === "number" && Number.isInteger(exitCode) ? { exitCode } : {}),
    ...(signal ? { signal } : {}),
    ...(stderr ? { sanitizedStderrTail: stderr } : {}),
    ...(input.eventId ? { eventId: input.eventId } : {}),
    runId: input.runId,
    attemptNumber: input.attemptNumber,
  };
}

export function registerEventRoutes(
  router: Router,
  ctx: AcpContext,
  auth: ReturnType<typeof makeAuth>,
  barrier: ReturnType<typeof makeReviewBarrier>,
) {
  const { workSessions, agentRegistry, eventStore, approvalRequests, reviewWorkflow } = ctx;
  const { authGate, requireAgentOwnership } = auth;
  const { TERMINAL_SESSION_STATUSES, evaluateCompletion } = barrier;

  // ── Adapter → Kontrol lifecycle events ──────────────
  // The CRUSH adapter POSTs run lifecycle events here (authenticated with the
  // shared secret). Kontrol turns them into durable work-session events that
  // drive the WebUI watcher, and updates the run's heartbeat/lease.
  const ADAPTER_EVENT_TYPE_TO_RUN: Record<string, string> = {
    started: "agent.run.started",
    heartbeat: "agent.run.heartbeat",
    output_delta: "agent.run.output_delta",
    thought_delta: "agent.run.thought_delta",
    tool_started: "agent.tool.started",
    tool_completed: "agent.tool.completed",
    tool_failed: "agent.tool.failed",
    plan_updated: "agent.plan.updated",
    completed: "agent.run.completed",
    failed: "agent.run.failed",
    cancelled: "agent.run.cancelled",
    // Migration: older adapters reported a nonzero exit as `exited`, which
    // Kontrol rejected with HTTP 400 and silently stranded the work session.
    // Map it to the same durable event as `failed` so legacy adapters still work.
    exited: "agent.run.failed",
  };

  const APPROVAL_EVENT_TYPES = new Set([
    "approval.requested",
    "approval_requested",
    "permission.requested",
    "permission_requested",
    "confirmation.requested",
    "confirmation_requested",
    "user_input.required",
    "user_input_required",
  ]);

// These payload keys are populated from Kontrol's persisted run, current
// attempt, or authenticated request envelope. Adapters may include arbitrary
// diagnostic fields, but cannot claim server-owned event identity.
const SERVER_OWNED_EVENT_PAYLOAD_FIELDS = new Set([
  "runId",
  "remoteRunId",
  "attemptNumber",
  "dispatchId",
  "workSessionId",
  "eventId",
  "agentId",
  "agentName",
  "workerFailureEvidence",
]);

const ADAPTER_TERMINAL_EVENT_TYPES = new Set(["completed", "failed", "cancelled", "exited"]);

function dispatchReceiptAcknowledgement(
  body: { type?: string; event_id?: string; remote_run_id?: string; attempt_number?: number },
  run: { runId: string; remoteRunId?: string },
  attempt: { dispatchIdempotencyKey: string; runId: string; attemptNumber: number; remoteRunId?: string } | undefined,
  durableOutcomeObserved: boolean,
): Record<string, unknown> | undefined {
  if (!durableOutcomeObserved || !body.type || !ADAPTER_TERMINAL_EVENT_TYPES.has(body.type)) return undefined;
  if (!attempt?.dispatchIdempotencyKey || attempt.runId !== run.runId || !attempt.remoteRunId) return undefined;
  if (typeof body.event_id !== "string" || body.event_id.length === 0) return undefined;
  if (body.attempt_number !== attempt.attemptNumber || body.remote_run_id !== attempt.remoteRunId) return undefined;
  return {
    dispatch_receipt_acknowledged: true,
    dispatch_idempotency_key: attempt.dispatchIdempotencyKey,
    remote_run_id: attempt.remoteRunId,
    attempt_number: attempt.attemptNumber,
    event_id: body.event_id,
  };
}

function eventMatchesDispatch(event: { type: string; payload: Record<string, unknown> }, run: { runId: string; remoteRunId?: string }, body: { type?: string; event_id?: string; remote_run_id?: string; attempt_number?: number }, attempt: { dispatchIdempotencyKey: string; runId: string; attemptNumber: number; remoteRunId?: string } | undefined): boolean {
  return Boolean(
    body.type
    && ADAPTER_TERMINAL_EVENT_TYPES.has(body.type)
    && attempt?.dispatchIdempotencyKey
    && event.payload.runId === run.runId
    && event.payload.remoteRunId === body.remote_run_id
    && event.payload.remoteRunId === attempt.remoteRunId
    && event.payload.attemptNumber === body.attempt_number
    && event.payload.dispatchId === attempt.dispatchIdempotencyKey,
  );
}

  router.post("/runs/:run_id/events", async (req, res) => {
    const role = authGate(req, res, ["agent", "operator"]);
    if (!role) return;

    const run = agentRegistry.getRun(req.params.run_id);
    if (!run) { res.status(404).json({ error: { code: "not_found", message: "Run not found" } }); return; }

    const parsedEvent = acpRunEventSchema.safeParse(req.body);
    if (!parsedEvent.success) {
      res.status(400).json({ error: { code: "invalid_input", message: "Invalid ACP lifecycle event", issues: parsedEvent.error.issues } });
      return;
    }
    const body = parsedEvent.data;
    const authoritativeAttempt = agentRegistry.getLatestDispatchAttemptForRun(run.runId);
    const eventDispatchAttempt = body.dispatch_idempotency_key
      ? agentRegistry.getDispatchAttemptByIdempotencyKey(body.dispatch_idempotency_key)
      : authoritativeAttempt;
    // Run identity is immutable origin provenance; the dispatch attempt owns
    // the authenticated destination identity for a resumed execution.
    const eventAgentId = eventDispatchAttempt?.agentId ?? run.agentId;
    const eventAgentName = eventAgentId
      ? (agentRegistry.listAlive().find((agent) => agent.id === eventAgentId)?.name
        ?? (() => {
          try {
            const row = ctx.database?.sqlite.prepare("select name from agent_registry where id = ? limit 1").get(eventAgentId) as { name?: string } | undefined;
            return typeof row?.name === "string" && row.name.length > 0 ? row.name : undefined;
          } catch {
            return undefined;
          }
        })())
      : undefined;
    if (body.dispatch_idempotency_key && (!eventDispatchAttempt
      || eventDispatchAttempt.runId !== run.runId
      || body.attempt_number !== eventDispatchAttempt.attemptNumber
      || body.remote_run_id !== eventDispatchAttempt.remoteRunId)) {
      res.status(409).json({ error: { code: "dispatch_attempt_mismatch", message: "Lifecycle event does not match its durable dispatch attempt." } });
      return;
    }

    if (!body.type || (!ADAPTER_EVENT_TYPE_TO_RUN[body.type] && !APPROVAL_EVENT_TYPES.has(body.type))) {
      res.status(400).json({ error: { code: "invalid_input", message: "unknown or missing event type" } });
      return;
    }
    // The adapter must report the same work session the run was created for.
    if (run.workSessionId && body.work_session_id !== run.workSessionId) {
      res.status(409).json({ error: { code: "conflict", message: "work_session_id does not match run" } });
      return;
    }
    if (role === "agent") {
      // Agent ownership is header-bound; accepting the body copy here would
      // let a caller choose which registered identity it claims to be.
      if (!requireAgentOwnership(req, res, role, eventAgentId)) return;
      if (body.agent_id && body.agent_id !== eventAgentId) {
        res.status(403).json({ error: { code: "forbidden", message: "agent_id does not match the bound dispatch attempt" } });
        return;
      }
    }

    // A scheduled read-only execution has no checkout mutation lease. The
    // gateway persists its execution mode on the ACP run before sending the
    // adapter request, because the scheduler's work-session link may not yet
    // have been projected onto the scheduled-job row when an eager worker
    // reports its first event. The signed grant must still bind this exact
    // current attempt and workspace.
    let readOnlyExecutionAuthorized = false;
    if (run.scheduledExecutionMode === "read_only_audit") {
      let workspaceRoot: string | undefined;
      try {
        workspaceRoot = run.workspaceSessionId
          ? await realpath(ctx.workspaces.getWorkspace(run.workspaceSessionId).root)
          : undefined;
      } catch { /* reject below when the canonical workspace cannot be recovered */ }
      const grantValid = Boolean(
        eventDispatchAttempt
        && run.workSessionId
        && workspaceRoot
        && eventAgentId
        && verifyReadOnlyExecutionGrant(
          body.read_only_execution_grant,
          ctx.adapterSecret ?? ctx.sharedSecret,
          {
            workSessionId: run.workSessionId,
            workspaceSessionId: run.workspaceSessionId,
            workspaceRoot,
            agentId: eventAgentId,
            runId: run.runId,
            attemptNumber: body.attempt_number ?? run.attemptNumber,
            dispatchIdempotencyKey: eventDispatchAttempt.dispatchIdempotencyKey,
          },
        ),
      );
      if (!grantValid) {
        res.status(403).json({ error: { code: "read_only_grant_invalid", message: "Scheduled read-only event lacks a valid current-attempt execution grant." } });
        return;
      }
      readOnlyExecutionAuthorized = true;
    }

    // P0 #7: bind lifecycle events to the exact dispatch attempt. An event
    // from a superseded attempt is recorded diagnostically and idempotently
    // acked — it must never mutate the current attempt's state.
    if (body.attempt_number !== undefined && run.attemptNumber !== undefined && body.attempt_number !== run.attemptNumber) {
      const priorStaleEvent = body.event_id ? eventStore?.getEventById(body.event_id) : undefined;
      if (priorStaleEvent) {
        const acknowledgement = eventMatchesDispatch(priorStaleEvent, run, body, eventDispatchAttempt)
          ? dispatchReceiptAcknowledgement(body, run, eventDispatchAttempt, true)
          : undefined;
        res.status(202).json({
          run_id: run.runId,
          status: run.status,
          accepted: true,
          duplicate: true,
          stale_attempt: true,
          ...(acknowledgement ?? {}),
        });
        return;
      }
      eventStore?.appendEvent({
        id: body.event_id,
        type: "agent.event.stale_attempt",
        sessionId: run.workSessionId ?? run.workspaceSessionId ?? "",
        payload: {
          runId: run.runId,
          remoteRunId: body.remote_run_id,
          attemptNumber: body.attempt_number,
          dispatchId: eventDispatchAttempt?.dispatchIdempotencyKey,
          eventAttempt: body.attempt_number,
          currentAttempt: run.attemptNumber,
          eventType: body.type,
          ...(stringPayload(body.payload?.final_output) !== undefined
            ? { final_output: stringPayload(body.payload?.final_output) }
            : {}),
        },
      }, { publish: false });
      if (body.type === "started" || body.type === "heartbeat") {
        res.status(409).json({
          error: {
            code: "workspace_lease_lost",
            message: "This worker attempt no longer owns the active checkout lease.",
          },
        });
        return;
      }
      const staleEvent = body.event_id ? eventStore?.getEventById(body.event_id) : undefined;
      const acknowledgement = eventMatchesDispatch(staleEvent ?? { type: "agent.event.stale_attempt", payload: {} }, run, body, eventDispatchAttempt)
        ? dispatchReceiptAcknowledgement(body, run, eventDispatchAttempt, true)
        : undefined;
      res.status(202).json({ run_id: run.runId, status: run.status, ignored: true, stale_attempt: true, ...(acknowledgement ?? {}) });
      return;
    }

    // P0 #7: remote_run_id is immutable once attached to the current attempt.
    if (body.remote_run_id && run.remoteRunId && body.remote_run_id !== run.remoteRunId) {
      res.status(409).json({ error: { code: "conflict", message: `remote_run_id does not match the attached execution attempt (${run.remoteRunId})` } });
      return;
    }

    // Cancellation owns the logical outcome. An exact current-attempt exit
    // is termination evidence, never a successful completion of cancelled work.
    const handleCancellingEvent = async (): Promise<boolean> => {
      const liveRun = agentRegistry.getRun(run.runId);
      const liveSession = run.workSessionId ? workSessions.get(run.workSessionId) : undefined;
      if (liveRun?.status !== "cancelling" && liveSession?.status !== "cancelling") return false;
      if (!body.type || !ADAPTER_TERMINAL_EVENT_TYPES.has(body.type)) {
        res.status(409).json({ error: { code: "workspace_lease_lost", message: "Cancellation has fenced this execution." } });
        return true;
      }
      const exact = Boolean(body.event_id && eventDispatchAttempt
        && body.remote_run_id === liveRun?.remoteRunId
        && body.attempt_number === liveRun?.attemptNumber
        && eventDispatchAttempt.dispatchIdempotencyKey === agentRegistry.getLatestDispatchAttemptForRun(run.runId)?.dispatchIdempotencyKey);
      if (!exact || !liveSession || !reviewWorkflow || !eventStore || !eventDispatchAttempt) {
        res.status(409).json({ error: { code: "conflict", message: "Cancellation requires exact current-attempt termination evidence." } });
        return true;
      }
      const existing = eventStore.getEventById(body.event_id!);
      if (existing && !eventMatchesDispatch(existing, run, body, eventDispatchAttempt)) {
        res.status(409).json({ error: { code: "conflict", message: "Termination event identity conflict." } });
        return true;
      }
      const settled = await reviewWorkflow.finalizeCancellation({ sessionId: liveSession.id, reason: "current worker attempt terminated during cancellation",
        adapterEvent: { id: body.event_id!, runId: run.runId, remoteRunId: body.remote_run_id!,
          attemptNumber: body.attempt_number!, dispatchIdempotencyKey: eventDispatchAttempt.dispatchIdempotencyKey } });
      if (settled.status === "cancelling" && !existing) {
        eventStore.appendEvent({ id: body.event_id, type: "worker.attempt.exited_during_cancellation",
          sessionId: liveSession.id, payload: { runId: run.runId, remoteRunId: body.remote_run_id,
          attemptNumber: body.attempt_number, dispatchId: eventDispatchAttempt.dispatchIdempotencyKey, eventType: body.type } });
      }
      if (settled.status === "cancelling") agentRegistry.updateRun(run.runId, { finishedAt: new Date().toISOString(), workerLeaseUntil: null });
      const persisted = eventStore.getEventById(body.event_id!);
      res.status(202).json({ run_id: run.runId, status: agentRegistry.getRun(run.runId)?.status,
        accepted: true, ...dispatchReceiptAcknowledgement(body, run, eventDispatchAttempt,
          Boolean(persisted && eventMatchesDispatch(persisted, run, body, eventDispatchAttempt))) });
      return true;
    };

    const cancellingNow = () => agentRegistry.getRun(run.runId)?.status === "cancelling"
      || (run.workSessionId !== undefined && workSessions.get(run.workSessionId)?.status === "cancelling");
    if (cancellingNow() && await handleCancellingEvent()) return;

    // Heartbeats are an acknowledged fencing protocol. The adapter must prove
    // possession of the exact nonce issued for this dispatch; Kontrol must not
    // look up and renew its own current token on the adapter's behalf.
    let workspaceLeaseExpiresAt: string | undefined;
    if ((body.type === "started" || body.type === "heartbeat") && run.workSessionId && !readOnlyExecutionAuthorized) {
      if (!body.workspace_lease_nonce) {
        res.status(409).json({
          error: {
            code: "workspace_lease_lost",
            message: "Workspace lease renewal requires the fencing nonce issued to this worker attempt.",
          },
        });
        return;
      }
      const renewed = workSessions.renewWorkspaceLeaseForSession(
        run.workSessionId,
        undefined,
        body.workspace_lease_nonce,
      );
      const lease = workSessions.getWorkspaceLeaseForSession(run.workSessionId);
      if (
        renewed !== 1 ||
        !lease ||
        lease.leaseNonce !== body.workspace_lease_nonce ||
        lease.workspaceSessionId !== run.workspaceSessionId
      ) {
        res.status(409).json({
          error: {
            code: "workspace_lease_lost",
            message: "Workspace lease is missing, expired, or belongs to a newer worker attempt.",
          },
        });
        return;
      }
      workspaceLeaseExpiresAt = lease.expiresAt;
    }

    if (body.event_id && eventStore) {
      const existing = eventStore.getEventById(body.event_id);
      if (existing) {
        const acknowledgement = eventMatchesDispatch(existing, run, body, eventDispatchAttempt)
          ? dispatchReceiptAcknowledgement(body, run, eventDispatchAttempt, true)
          : undefined;
        res.status(202).json({
          run_id: run.runId,
          status: run.status,
          accepted: true,
          duplicate: true,
          event_id: body.event_id,
          ...(acknowledgement ?? {}),
        });
        return;
      }
    }

    const now = new Date().toISOString();
    if (APPROVAL_EVENT_TYPES.has(body.type)) {
      if (!approvalRequests) {
        res.status(500).json({ error: { code: "server_error", message: "Approval request store unavailable" } });
        return;
      }
      const sessionId = run.workSessionId;
      const workspaceSessionId = run.workspaceSessionId;
      if (!workspaceSessionId) {
        res.status(409).json({ error: { code: "conflict", message: "run has no workspace session" } });
        return;
      }
      const payload = body.payload ?? {};
      // The agent may either fire-and-forget (wait:false) or block for the human
      // decision (default). A blocking request holds this HTTP call open until
      // the reviewer resolves the approval, then returns the decision inline so
      // the agent's tool call can proceed or abort. Without this the generic
      // approval flow was write-only: the agent could never learn the outcome.
      const wantsDecision = payload.wait !== false && eventStore !== undefined;
      const eventSessionId = sessionId ?? workspaceSessionId;

      // The predicate closes over this ref; it is populated with the concrete
      // approvalId immediately after create() but BEFORE we await, and the
      // subscription is installed first so a fast human decision can never
      // resolve in the gap between create and wait (lost-wakeup safe).
      // Wake on BOTH approval.resolved AND approval.cancelled, then reread the
      // authoritative durable row so cancellation never sleeps until timeout.
      const approvalIdRef: { id?: string } = {};
      const resolutionPromise = wantsDecision
        ? eventStore.waitForEvent(
            eventSessionId,
            undefined,
            (e: { type?: string; payload?: Record<string, unknown> }) =>
              (e.type === "approval.resolved" || e.type === "approval.cancelled")
              && approvalIdRef.id !== undefined
              && e.payload?.approvalId === approvalIdRef.id,
            APPROVAL_WAIT_TIMEOUT_MS,
          )
        : undefined;

      const request = approvalRequests.create({
        kind: body.type.startsWith("user_input") ? "user_input" : "agent_permission",
        workspaceSessionId,
        workSessionId: sessionId,
        runId: run.runId,
        agentId: eventAgentId ?? run.agentId,
        title: stringPayload(payload.title) ?? stringPayload(payload.tool) ?? "Agent approval requested",
        description: stringPayload(payload.description) ?? stringPayload(payload.message),
        risk: stringPayload(payload.risk),
        tool: stringPayload(payload.tool),
        command: stringPayload(payload.command),
        path: stringPayload(payload.path),
        options: parseApprovalOptions(payload.options),
        expiresAt: stringPayload(payload.expiresAt),
      });
      approvalIdRef.id = request.approvalId;
      eventStore?.appendEvent({
        id: body.event_id,
        type: "approval.requested",
        sessionId: eventSessionId,
        payload: {
          ...approvalToEventPayload(request),
          ...(eventAgentId ? { agentId: eventAgentId } : {}),
          ...(eventAgentName ? { agentName: eventAgentName } : {}),
        },
      });

      if (!resolutionPromise) {
        res.status(202).json({ approval_id: request.approvalId, status: request.status });
        return;
      }

      const resolution = await resolutionPromise;
      const latest = approvalRequests.get(request.approvalId);
      if (latest && latest.status !== "pending") {
        const resRecord = latest.resolution ?? {};
        const decision = latest.status === "approved"
          ? "approve"
          : latest.status === "denied"
            ? (resRecord.effect === "changes_requested" ? "changes_requested" : "deny")
            : null;
        res.status(200).json({
          approval_id: request.approvalId,
          status: latest.status,
          decision,
          option_id: stringPayload(resRecord.optionId) ?? null,
          reason: stringPayload(resRecord.reason),
        });
        return;
      }
      if (!resolution) {
        // The long-poll window elapsed WITHOUT a human decision. This is NOT a
        // denial — people step away, and (like the CLI coding agents) the tool
        // call must simply keep waiting. The approval row stays pending; we tell
        // the caller to re-park via GET /approvals/:id/decision. No verdict is
        // fabricated and no work is dropped.
        res.status(200).json({
          approval_id: request.approvalId,
          status: "pending",
          decision: null,
          still_pending: true,
          poll_url: `/approvals/${encodeURIComponent(request.approvalId)}/decision`,
        });
        return;
      }
      const rp = resolution.payload ?? {};
      const isCancelled = resolution.type === "approval.cancelled" || rp.status === "cancelled";
      res.status(200).json({
        approval_id: request.approvalId,
        status: isCancelled ? "cancelled" : (stringPayload(rp.status) ?? (rp.decision === "approve" ? "approved" : "denied")),
        decision: isCancelled ? null : (stringPayload(rp.decision) ?? "deny"),
        option_id: isCancelled ? null : (stringPayload(rp.optionId) ?? null),
        reason: stringPayload(rp.reason),
      });
      return;
    }

    // P0 #8: terminal logical-run states are MONOTONIC. Once a run reaches
    // approved/rejected/cancelled/failed/failed_protocol, no later lifecycle
    // event may move it to another terminal state (a late `failed` must not
    // overwrite an `approved` run). Exact duplicate terminal delivery is an
    // idempotent ack; any other late terminal event is recorded and ignored.
    const terminalRunStatus = new Set(["approved", "rejected", "cancelled", "failed", "failed_protocol"]);
    const duplicateDelivery = body.type === "completed" && run.status === "approved";
    if (terminalRunStatus.has(run.status)) {
      if (duplicateDelivery) {
        res.status(202).json({ run_id: run.runId, status: run.status, ignored: true, duplicate: true });
        return;
      }
      eventStore?.appendEvent({
        type: "agent.event.after_terminal",
        sessionId: run.workSessionId ?? run.workspaceSessionId ?? "",
        payload: { runId: run.runId, runStatus: run.status, eventType: body.type },
      }, { publish: false });
      res.status(202).json({ run_id: run.runId, status: run.status, ignored: true, terminal_monotonic: true });
      return;
    }

    const sessionId = run.workSessionId;
    const session = sessionId ? workSessions.get(sessionId) : undefined;
    const gatedCompletedTurn =
      body.type === "completed" &&
      (requiresReviewerApproval(session?.completionPolicy) || Boolean(session?.latestSubmission));

    agentRegistry.updateRun(run.runId, {
      status: body.type === "started" ? "running" : run.status,
      remoteRunId: body.remote_run_id ?? run.remoteRunId,
      lastHeartbeatAt: now,
      workerLeaseUntil: body.type === "started" || body.type === "heartbeat"
        ? new Date(Date.now() + 30_000).toISOString()
        : run.workerLeaseUntil,
      ...(body.type === "completed" || body.type === "failed" || body.type === "cancelled"
        ? (() => {
            const finalOutput = stringPayload(body.payload?.final_output);
            if (finalOutput === undefined) return {};
            const outputPreview = finalOutput.slice(0, 2000);
            const outputJson = serializeFinalAcpResult({}, finalOutput);
            return {
              outputPreview,
              outputJson,
              ...initialReportDeliveryFields(outputJson, outputPreview),
            };
          })()
        : {}),
    });

    if (body.type === "completed" && session && (session.taskKind === "audit" || session.taskContract?.requireCompleteReport || session.taskContract?.reportDepth === "full")) {
      const freshSession = workSessions.get(session.id) ?? session;
      const auditCompletion = evaluateWorkSessionAuditCompletion({
        session: freshSession,
        run: agentRegistry.getRun(run.runId),
        latestSubmission: freshSession.latestSubmission,
        observedToolEvents: workSessions.getSuccessfulInspectionEvents?.(freshSession.id)
          ?? workSessions.getAllToolEvents(freshSession.id),
      });
      eventStore?.appendEvent({
        type: "audit.completeness.evaluated",
        sessionId: freshSession.id,
        payload: {
          runId: run.runId,
          provisional: freshSession.status !== "approved",
          auditLifecycleState: auditCompletion.auditLifecycleState,
          inspectionComplete: auditCompletion.inspectionComplete,
          readyToSubmitReport: auditCompletion.readyToSubmitReport,
          completionEligible: auditCompletion.completionEligible,
          missingComponents: auditCompletion.missingComponents,
          blockingReasons: auditCompletion.blockingReasons,
          reportDeliveryState: auditCompletion.reportDeliveryState,
        },
      });
    }

    // Defect #1: a worker CRASH while the review is still open must not emit the
    // terminal agent.run.failed — the WebUI would drop a resumable session. That
    // case is handled below with the non-terminal worker.attempt.failed event.
    const currentSessionForCrash = sessionId !== undefined ? workSessions.get(sessionId) : undefined;
    const changesRequestedSourceExit = Boolean(
      currentSessionForCrash?.status === "changes_requested"
      && currentSessionForCrash.latestSubmission?.producerRunId === run.runId
      && (run.attemptNumber === undefined || currentSessionForCrash.latestSubmission.producerAttemptNumber === run.attemptNumber),
    );
    const awaitingReviewCrash =
      (body.type === "failed" || body.type === "exited") &&
      sessionId !== undefined &&
      (currentSessionForCrash?.status === "awaiting_review" || changesRequestedSourceExit);
    const workflowHandledCancellation =
      body.type === "cancelled" &&
      sessionId !== undefined &&
      reviewWorkflow !== undefined &&
      session !== undefined &&
      !TERMINAL_SESSION_STATUSES.has(session.status);
    if (sessionId && eventStore && !awaitingReviewCrash && !workflowHandledCancellation) {
      const scheduledJobForSession = sessionId ? ctx.scheduledJobs?.getByWorkSessionId(sessionId) : undefined;
      const scheduledAttempt = scheduledJobForSession
        ? ctx.scheduledJobs!.getAttempt(scheduledJobForSession.id)
        : undefined;
      const authorizedOutputs = Array.isArray(scheduledJobForSession?.policySnapshotJson.allowedOutputs)
        ? scheduledJobForSession.policySnapshotJson.allowedOutputs as Array<{ path?: string; expectedSha256?: string }>
        : [];
      const currentAttemptId = scheduledAttempt?.id;
      const currentAttemptNumber = scheduledAttempt?.acpAttemptNumber ?? run.attemptNumber ?? 1;
      const committedReceipts = (scheduledAttempt?.publicationReceipts ?? []).filter((receipt: Record<string, unknown>) =>
        receipt.outcome === "committed"
        && receipt.readBackVerified === true
        && receipt.attemptId === currentAttemptId
        && receipt.attemptNumber === currentAttemptNumber);
      const receiptPaths = new Set<string>();
      let conflictingCommittedReceipts = false;
      for (const receipt of committedReceipts) {
        const path = typeof receipt.path === "string" ? receipt.path : undefined;
        if (!path || receiptPaths.has(path)) {
          conflictingCommittedReceipts = true;
          break;
        }
        receiptPaths.add(path);
      }
      const unresolvedPublicationFailure = (scheduledAttempt?.publicationReceipts ?? []).some((receipt: Record<string, unknown>) =>
        receipt.outcome === "rejected" || receipt.outcome === "conflict");
      const outputsVerified = authorizedOutputs.length > 0
        && authorizedOutputs.every((output) =>
          typeof output?.path === "string"
          && receiptPaths.has(output.path)
          && committedReceipts.some((receipt: Record<string, unknown>) =>
            receipt.path === output.path
            && (output.expectedSha256 === undefined || receipt.sha256 === output.expectedSha256)));
      const autonomousBoundedWrite = body.type === "completed"
        && session?.completionPolicy === "agent_completion"
        && scheduledJobForSession?.executionMode === "bounded_file_write"
        && outputsVerified
        && !conflictingCommittedReceipts
        && !unresolvedPublicationFailure;
      const eventType = (gatedCompletedTurn || autonomousBoundedWrite) ? "worker.turn.completed" : ADAPTER_EVENT_TYPE_TO_RUN[body.type]!;
      const failureEvidence = body.type === "failed" || body.type === "exited"
        ? workerFailureEvidence({
            payload: body.payload,
            eventId: body.event_id,
            runId: run.runId,
            attemptNumber: run.attemptNumber ?? 1,
          })
        : undefined;
      const adapterPayload = Object.fromEntries(
        Object.entries(body.payload ?? {}).filter(([key]) =>
          !SERVER_OWNED_EVENT_PAYLOAD_FIELDS.has(key)
          && !(failureEvidence && ["error", "message", "stderr", "exit_code", "signal"].includes(key))),
      );
      const eventPayload = {
        ...adapterPayload,
        ...(autonomousBoundedWrite ? { autonomousCompletion: true } : {}),
        ...(failureEvidence
          ? {
              workerFailureEvidence: failureEvidence,
              ...(failureEvidence.reason ? { reason: failureEvidence.reason } : {}),
            }
          : {}),
        runId: run.runId,
        remoteRunId: body.remote_run_id ?? run.remoteRunId,
        attemptNumber: body.attempt_number ?? run.attemptNumber ?? 1,
        ...(eventAgentId ? { agentId: eventAgentId } : {}),
        ...(eventAgentName ? { agentName: eventAgentName } : {}),
        ...(eventDispatchAttempt?.dispatchIdempotencyKey
          ? { dispatchId: eventDispatchAttempt.dispatchIdempotencyKey }
          : {}),
        workSessionId: sessionId,
        ...(body.event_id ? { eventId: body.event_id } : {}),
      };
      if (eventType === "agent.run.output_delta" || eventType === "agent.run.thought_delta") {
        // This writes the event-id receipt and fragment to SQLite before the
        // route can return 202. Coalescing into event_log happens asynchronously.
        eventStore.appendTelemetryIngress({
          id: body.event_id,
          type: eventType,
          sessionId,
          workspaceSessionId: run.workspaceSessionId,
          payload: eventPayload,
        });
      } else {
        eventStore?.appendEvent({
          id: body.event_id,
          type: eventType,
          sessionId,
          payload: eventPayload,
        });
      }
    }

    if (body.type === "completed") {
      await evaluateCompletion(run.runId, sessionId ?? "");
      // Reviewed completion awaits snapshot capture; cancellation can win
      // during that await. The same exact exit evidence must settle it.
      if (cancellingNow() && await handleCancellingEvent()) return;
    } else if (body.type === "cancelled") {
      const session = sessionId ? workSessions.get(sessionId) : undefined;
      if (session && !TERMINAL_SESSION_STATUSES.has(session.status) && reviewWorkflow) {
        await reviewWorkflow.finalizeCancellation({
          sessionId: session.id,
          reason: stringPayload(body.payload?.message) ?? "worker cancelled",
          ...(body.event_id && body.remote_run_id && body.attempt_number !== undefined && eventDispatchAttempt?.dispatchIdempotencyKey
            ? {
                adapterEvent: {
                  id: body.event_id,
                  runId: run.runId,
                  remoteRunId: body.remote_run_id,
                  attemptNumber: body.attempt_number,
                  dispatchIdempotencyKey: eventDispatchAttempt.dispatchIdempotencyKey,
                },
              }
            : {}),
        });
      } else {
        agentRegistry.updateRun(run.runId, { status: "cancelled", finishedAt: now, workerLeaseUntil: null });
      }
    } else if (body.type === "failed" || body.type === "exited") {
      // An execution/infrastructure failure is distinct from a protocol
      // violation. Conflation (the old `failed_protocol` rewrite) wrongly
      // stranded sessions whose only crime was a crashed worker — including a
      // worker that crashed AFTER submitting, while the durable review was
      // still open. Map to `failed`; only a zero-exit in the wrong session
      // state (handled by evaluateCompletion) is a protocol failure.
      const session = sessionId ? workSessions.get(sessionId) : undefined;
      const failureEvidence = workerFailureEvidence({
        payload: body.payload,
        eventId: body.event_id,
        runId: run.runId,
        attemptNumber: run.attemptNumber ?? 1,
      });
      const errorMessage = failureEvidence.reason ?? "worker process exited";
      if (session && (session.status === "awaiting_review" || changesRequestedSourceExit)) {
        // Worker died after submitting (either while awaiting review or while
        // finishing after changes_requested). Keep the durable review OPEN
        // (resumable): mark the attempt detached and do NOT mark the session
        // terminal — the continuation dispatcher can resume attempt N+1.
        agentRegistry.updateRun(run.runId, {
          status: session.status === "changes_requested" ? "changes_requested" : "awaiting_review",
          finishedAt: new Date().toISOString(),
          workerLeaseUntil: null,
        });
        eventStore?.appendEvent({
          id: body.event_id,
          type: "worker.attempt.failed",
          sessionId: session.id,
          payload: {
            runId: run.runId,
            remoteRunId: run.remoteRunId,
            attemptNumber: run.attemptNumber ?? 1,
            ...(eventAgentId ? { agentId: eventAgentId } : {}),
            ...(eventAgentName ? { agentName: eventAgentName } : {}),
            ...(eventDispatchAttempt?.dispatchIdempotencyKey ? { dispatchId: eventDispatchAttempt.dispatchIdempotencyKey } : {}),
            resumable: true,
            reason: errorMessage,
            workerFailureEvidence: failureEvidence,
            ...(stringPayload(body.payload?.final_output) !== undefined
              ? { final_output: stringPayload(body.payload?.final_output) }
              : {}),
            ...(body.payload?.report_availability === "unavailable" || body.payload?.report_availability === "no_output"
              ? { report_availability: body.payload.report_availability }
              : {}),
          },
        });
      } else if (session && !TERMINAL_SESSION_STATUSES.has(session.status)) {
        workSessions.updateStatus(session.id, "failed");
        eventStore?.appendEvent({
          type: "agent.run.failed",
          sessionId: session.id,
          payload: {
            runId: run.runId,
            remoteRunId: run.remoteRunId,
            attemptNumber: run.attemptNumber ?? 1,
            ...(eventAgentId ? { agentId: eventAgentId } : {}),
            ...(eventAgentName ? { agentName: eventAgentName } : {}),
            ...(eventDispatchAttempt?.dispatchIdempotencyKey ? { dispatchId: eventDispatchAttempt.dispatchIdempotencyKey } : {}),
            reason: errorMessage,
            workerFailureEvidence: failureEvidence,
          },
        });
        agentRegistry.updateRun(run.runId, { status: "failed", errorMessage, finishedAt: now });
      } else {
        agentRegistry.updateRun(run.runId, { status: "failed", errorMessage, finishedAt: now });
      }
    }

    const finalRun = agentRegistry.getRun(run.runId);
    const finalSession = finalRun?.workSessionId ? workSessions.get(finalRun.workSessionId) : undefined;
    const persistedTerminalEvent = body.event_id ? eventStore?.getEventById(body.event_id) : undefined;
    const dispatchReceiptAck = dispatchReceiptAcknowledgement(
      body,
      run,
      eventDispatchAttempt,
      Boolean(persistedTerminalEvent && eventMatchesDispatch(persistedTerminalEvent, run, body, eventDispatchAttempt)),
    );
    res.status(202).json({
      run_id: run.runId,
      status: finalRun?.status ?? run.status,
      work_session_status: finalSession?.status,
      ...(workspaceLeaseExpiresAt ? { workspace_lease_expires_at: workspaceLeaseExpiresAt } : {}),
      accepted: true,
      ...(dispatchReceiptAck ?? {}),
    });
  });

  function stringPayload(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }

  function parseApprovalOptions(value: unknown): ApprovalOption[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const options = value.flatMap((entry): ApprovalOption[] => {
      if (!entry || typeof entry !== "object") return [];
      const obj = entry as Record<string, unknown>;
      const id = stringPayload(obj.id);
      const label = stringPayload(obj.label);
      const effect = obj.effect === "approve" || obj.effect === "deny" || obj.effect === "changes_requested"
        ? obj.effect
        : undefined;
      if (!id || !label || !effect) return [];
      return [{ id, label, effect, scope: obj.scope as ApprovalOption["scope"] }];
    });
    return options.length ? options : undefined;
  }

  function approvalToEventPayload(approval: NonNullable<ReturnType<ApprovalRequestManager["get"]>>): Record<string, unknown> {
    return {
      approvalId: approval.approvalId,
      kind: approval.kind,
      workspaceId: approval.workspaceSessionId,
      workspaceSessionId: approval.workspaceSessionId,
      workSessionId: approval.workSessionId,
      runId: approval.runId,
      agentId: approval.agentId,
      title: approval.title,
      description: approval.description,
      risk: approval.risk,
      tool: approval.tool,
      command: approval.command,
      path: approval.path,
      options: approval.options,
      status: approval.status,
      createdAt: approval.createdAt,
      expiresAt: approval.expiresAt,
    };
  }
}
