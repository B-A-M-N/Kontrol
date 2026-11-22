/**
 * Pure TypeScript projector from Kontrol durable `event_log` rows into
 * exact `acp-native-surface` v2 `SurfaceAction` envelopes.
 *
 * Safety & authority invariants:
 * - Every display-bound string key and value is recursively stripped of
 *   terminal control sequences (`sanitizeSurfaceText` / `sanitizeSurfaceValue`).
 * - `approval.open` carries canonical Kontrol approval-presentation metadata
 *   (`workspaceId`, `reviewerContextId`, `deliveryCorrelationId`,
 *   `presentationRequired`) and routes decisions through the existing
 *   `ApprovalPresentationStore` + policy approval authority.
 * - `NativeSurfaceReducer` is strictly single-session (rejects foreign
 *   `session_id`s); `NativeSurfaceStore` isolates concurrent workspace sessions.
 */
import { sanitizeSurfaceText, sanitizeSurfaceValue } from "./sanitize.js";
import {
  NATIVE_SURFACE_DISPATCH_TOOL,
  type ImplementedNativeSurfaceActionKind,
  type NativeSurfaceAction,
  type NativeSurfaceActionKind,
  type NativeSurfaceCapability,
} from "./types.js";

export interface KontrolSurfaceSourceEvent {
  seq: number;
  id: string;
  type: string;
  sessionId: string;
  workspaceSessionId?: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ApprovalPresentationMetadata {
  workspaceId: string;
  reviewerContextId?: string;
  deliveryCorrelationId?: string;
  presentationCorrelationId?: string;
  uiGeneration?: string;
  state: string;
  presentationRequired: boolean;
}

export interface ProjectSurfaceOptions {
  /** Fallback agent identifier when the event payload omits `agentId`/`agentName`. */
  defaultAgent?: string;
  /**
   * Optional server-side presentation resolver invoked when projecting
   * `policy.approval_requested` / `approval.requested` events so `approval.open`
   * carries the exact durable presentation correlation and reviewer context.
   */
  resolveApprovalPresentation?: (
    approvalId: string,
    workspaceId?: string,
  ) => ApprovalPresentationMetadata | undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function extractTextFromContent(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  const record = asRecord(content);
  if (record) {
    if (typeof record.text === "string") return record.text;
    if (typeof record.content === "string") return record.content;
    const nested = asRecord(record.content);
    if (nested && typeof nested.text === "string") return nested.text;
  }
  if (Array.isArray(content)) {
    const parts = content
      .map((item) => extractTextFromContent(item))
      .filter((part): part is string => typeof part === "string" && part.length > 0);
    if (parts.length > 0) return parts.join("");
  }
  return undefined;
}

function resolveAgent(event: KontrolSurfaceSourceEvent, options?: ProjectSurfaceOptions): string {
  const payload = event.payload;
  const raw =
    asString(payload.agentName)
    ?? asString(payload.agentId)
    ?? asString(payload.agent)
    ?? options?.defaultAgent
    ?? "kontrol";
  const clean = sanitizeSurfaceText(raw).trim();
  return clean.length > 0 ? clean : "kontrol";
}

function resolveSessionId(event: KontrolSurfaceSourceEvent): string {
  const raw =
    asString(event.sessionId)
    ?? asString(event.payload.workSessionId)
    ?? asString(event.workspaceSessionId)
    ?? asString(event.payload.workspaceId)
    ?? "workspace";
  const clean = sanitizeSurfaceText(raw).trim();
  return clean.length > 0 ? clean : "workspace";
}

function normalizeIsoTimestamp(raw: string): string {
  const ms = Date.parse(raw);
  if (Number.isFinite(ms)) {
    return new Date(ms).toISOString();
  }
  return new Date(0).toISOString();
}

function makeAction(
  event: KontrolSurfaceSourceEvent,
  agent: string,
  action: ImplementedNativeSurfaceActionKind,
  payload: Record<string, unknown>,
): NativeSurfaceAction {
  const seq = Number.isInteger(event.seq) && event.seq >= 0 ? event.seq : 0;
  const sessionId = resolveSessionId(event);
  const rawPayload: Record<string, unknown> = {
    ...payload,
    eventId: event.id,
    workSessionId: asString(event.payload.workSessionId) ?? sessionId,
    ...(asString(event.payload.runId) ? { runId: event.payload.runId } : {}),
    ...(asString(event.payload.agentId) ? { agentId: event.payload.agentId } : {}),
    ...(asString(event.payload.agentName) ? { agentName: event.payload.agentName } : {}),
  };
  return {
    action,
    agent,
    session_id: sessionId,
    payload: sanitizeSurfaceValue(rawPayload),
    seq,
    at: normalizeIsoTimestamp(event.createdAt),
  };
}

function projectRawAcpSessionUpdate(
  event: KontrolSurfaceSourceEvent,
  agent: string,
  update: Record<string, unknown>,
): NativeSurfaceAction[] {
  const kind = asString(update.sessionUpdate);
  if (!kind) return [];

  if (kind === "agent_message_chunk" || kind === "user_message_chunk" || kind === "agent_thought_chunk") {
    const role = kind === "user_message_chunk"
      ? "user"
      : kind === "agent_thought_chunk"
        ? "thought"
        : "assistant";
    const text = extractTextFromContent(update.content) ?? asString(update.text) ?? "";
    return [
      makeAction(event, agent, "chat.append", {
        role,
        text,
        ...(update.content !== undefined ? { content: update.content } : {}),
      }),
    ];
  }

  if (kind === "tool_call" || kind === "tool_call_update") {
    const toolCallId = asString(update.toolCallId) ?? asString(update.tool_call_id) ?? event.id;
    return [
      makeAction(event, agent, "tool.upsert", {
        tool_call_id: toolCallId,
        ...(asString(update.title) ? { title: update.title } : {}),
        ...(asString(update.kind) ? { kind: update.kind } : {}),
        ...(asString(update.status) ? { status: update.status } : {}),
        ...(update.rawInput !== undefined ? { raw_input: update.rawInput } : {}),
        ...(update.rawOutput !== undefined ? { raw_output: update.rawOutput } : {}),
        ...(update.content !== undefined ? { content: update.content } : {}),
        ...(Array.isArray(update.locations) ? { locations: update.locations } : {}),
      }),
    ];
  }

  if (kind === "plan") {
    const entries = Array.isArray(update.entries) ? update.entries : [];
    return [makeAction(event, agent, "plan.replace", { entries })];
  }

  if (kind === "current_mode_update") {
    return [
      makeAction(event, agent, "status.update", {
        mode_id: asString(update.currentModeId) ?? asString(update.modeId),
      }),
    ];
  }

  if (kind === "config_option_update" || kind === "session_config_options_update") {
    const configOptions = Array.isArray(update.configOptions)
      ? update.configOptions
      : Array.isArray(update.sessionConfigOptions)
        ? update.sessionConfigOptions
        : [];
    return [
      makeAction(event, agent, "status.update", {
        updateKind: kind,
        config_options: configOptions,
      }),
    ];
  }

  if (kind === "session_info_update") {
    return [
      makeAction(event, agent, "status.update", {
        ...(asString(update.title) ? { title: update.title } : {}),
        ...(asString(update.updatedAt) ? { updated_at: update.updatedAt } : {}),
      }),
    ];
  }

  if (kind === "available_commands_update") {
    return [
      makeAction(event, agent, "status.update", {
        available_commands: Array.isArray(update.availableCommands) ? update.availableCommands : [],
      }),
    ];
  }

  if (kind === "usage_update") {
    return [
      makeAction(event, agent, "status.update", {
        ...(typeof update.used === "number" ? { used: update.used } : {}),
        ...(typeof update.size === "number" ? { size: update.size } : {}),
        ...(update.cost !== undefined ? { cost: update.cost } : {}),
      }),
    ];
  }

  if (kind === "user_notice" || kind === "session_notice") {
    const notice = extractTextFromContent(update.content) ?? asString(update.message) ?? "";
    return [
      makeAction(event, agent, "status.update", {
        noticeKind: kind,
        notice,
      }),
    ];
  }

  return [
    makeAction(event, agent, "diagnostic.append", {
      source: "acp.session_update",
      sessionUpdate: kind,
    }),
  ];
}

function normalizeApprovalOptions(rawOptions: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(rawOptions)) return [];
  return rawOptions
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .map((entry) => ({
      option_id: asString(entry.id) ?? asString(entry.optionId) ?? asString(entry.option_id) ?? "",
      name: asString(entry.label) ?? asString(entry.name) ?? asString(entry.id) ?? "",
      kind: asString(entry.effect) ?? asString(entry.kind) ?? "approve",
      ...(asString(entry.scope) ? { scope: entry.scope } : {}),
    }))
    .filter((entry) => entry.option_id.length > 0);
}

/**
 * Project one durable Kontrol `event_log` record into zero or more
 * exact `acp-native-surface` v2 `SurfaceAction` objects.
 */
export function projectKontrolEventToNativeSurface(
  event: KontrolSurfaceSourceEvent,
  options?: ProjectSurfaceOptions,
): NativeSurfaceAction[] {
  const payload = event.payload ?? {};
  const agent = resolveAgent(event, options);

  // Heartbeats are transport liveness signals, not UI surface updates.
  if (event.type === "agent.run.heartbeat") {
    return [];
  }

  // Raw ACP `session/update` envelope(s) forwarded through Kontrol's event log
  // (including coalesced batches preserved in `payload.updates`).
  if (
    event.type === "agent.run.output_delta"
    && (payload.channel === "session/update" || (Array.isArray(payload.channels) && payload.channels.includes("session/update")))
  ) {
    if (Array.isArray(payload.updates) && payload.updates.length > 0) {
      const projected: NativeSurfaceAction[] = [];
      for (const item of payload.updates) {
        const rec = asRecord(item);
        const update = asRecord(rec?.update) ?? rec;
        if (update && asString(update.sessionUpdate)) {
          projected.push(...projectRawAcpSessionUpdate(event, agent, update));
        }
      }
      if (projected.length > 0) return projected;
    }
    const raw = asRecord(payload.raw);
    const update = asRecord(raw?.update) ?? asRecord(payload.update);
    if (update && asString(update.sessionUpdate)) {
      return projectRawAcpSessionUpdate(event, agent, update);
    }
  }

  switch (event.type) {
    case "agent.run.started":
      return [
        makeAction(event, agent, "session.lifecycle", {
          state: "running",
          terminal: false,
          ...(typeof payload.attemptNumber === "number" ? { attemptNumber: payload.attemptNumber } : {}),
        }),
      ];

    case "agent.run.output_delta": {
      const text =
        asString(payload.text)
        ?? asString(payload.delta)
        ?? asString(payload.chunk)
        ?? extractTextFromContent(payload.content)
        ?? "";
      if (!text) return [];
      return [
        makeAction(event, agent, "chat.append", {
          role: "assistant",
          text,
          ...(asString(payload.stream) ? { stream: payload.stream } : {}),
        }),
      ];
    }

    case "agent.run.thought_delta": {
      const text =
        asString(payload.text)
        ?? asString(payload.delta)
        ?? asString(payload.thought)
        ?? extractTextFromContent(payload.content)
        ?? "";
      if (!text) return [];
      return [
        makeAction(event, agent, "chat.append", {
          role: "thought",
          text,
        }),
      ];
    }

    case "agent.tool.started":
    case "agent.tool.completed":
    case "agent.tool.failed": {
      const status =
        event.type === "agent.tool.started"
          ? "in_progress"
          : event.type === "agent.tool.completed"
            ? "completed"
            : "failed";
      const toolCallId =
        asString(payload.toolCallId)
        ?? asString(payload.tool_call_id)
        ?? asString(payload.callId)
        ?? event.id;
      return [
        makeAction(event, agent, "tool.upsert", {
          tool_call_id: toolCallId,
          title: asString(payload.title) ?? asString(payload.tool) ?? asString(payload.name) ?? "tool",
          ...(asString(payload.kind) ? { kind: payload.kind } : {}),
          status,
          ...(payload.input !== undefined ? { raw_input: payload.input } : {}),
          ...(payload.raw_input !== undefined ? { raw_input: payload.raw_input } : {}),
          ...(payload.output !== undefined ? { raw_output: payload.output } : {}),
          ...(payload.raw_output !== undefined ? { raw_output: payload.raw_output } : {}),
          ...(asString(payload.error) ? { error: payload.error } : {}),
        }),
      ];
    }

    case "agent.plan.updated": {
      const entries = Array.isArray(payload.entries)
        ? payload.entries
        : Array.isArray(payload.plan)
          ? payload.plan
          : [];
      return [makeAction(event, agent, "plan.replace", { entries })];
    }

    // Real Kontrol policy enforcer emits `policy.approval_requested`;
    // ACP generic approvals emit `approval.requested`; dotted alias kept for compat.
    case "policy.approval_requested":
    case "approval.requested":
    case "policy.approval.requested": {
      const approvalId = asString(payload.approvalId) ?? event.id;
      const workspaceId =
        asString(payload.workspaceId)
        ?? asString(payload.workspaceSessionId)
        ?? event.workspaceSessionId;
      const presentation = options?.resolveApprovalPresentation?.(approvalId, workspaceId);
      const effectiveWorkspaceId = presentation?.workspaceId ?? workspaceId;
      const toolName = asString(payload.tool);
      const title =
        asString(payload.title)
        ?? (toolName ? `Approve ${toolName}` : "Approval requested");
      return [
        makeAction(event, agent, "approval.open", {
          request_id: approvalId,
          approvalId,
          kind: asString(payload.kind) ?? (event.type === "policy.approval_requested" ? "tool" : "agent_permission"),
          title,
          ...(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId } : {}),
          ...(asString(payload.description) ? { description: payload.description } : {}),
          ...(asString(payload.risk) ? { risk: payload.risk } : {}),
          ...(toolName ? { tool: toolName } : {}),
          ...(asString(payload.command) ? { command: payload.command } : {}),
          ...(asString(payload.path) ? { path: payload.path } : {}),
          ...(asString(payload.approvalKey) ? { approvalKey: payload.approvalKey } : {}),
          ...(asString(payload.origin) ? { origin: payload.origin } : {}),
          options: normalizeApprovalOptions(payload.options),
          ...(asString(payload.requestedAt) ? { requestedAt: payload.requestedAt } : {}),
          ...(asString(payload.expiresAt) ? { expiresAt: payload.expiresAt } : {}),
          ...(presentation
            ? {
                presentation: {
                  state: presentation.state,
                  workspaceId: presentation.workspaceId,
                  presentationRequired: presentation.presentationRequired,
                  ...(presentation.reviewerContextId ? { reviewerContextId: presentation.reviewerContextId } : {}),
                  ...(presentation.deliveryCorrelationId ? { deliveryCorrelationId: presentation.deliveryCorrelationId } : {}),
                  ...(presentation.presentationCorrelationId ? { presentationCorrelationId: presentation.presentationCorrelationId } : {}),
                  ...(presentation.uiGeneration ? { uiGeneration: presentation.uiGeneration } : {}),
                },
              }
            : {}),
          // Explicit Kontrol authority contract: native TUIs participate in
          // ApprovalPresentationStore (present -> acknowledge -> decide) and
          // never reply directly to an ACP subprocess.
          authority: {
            owner: "kontrol",
            dispatchTool: NATIVE_SURFACE_DISPATCH_TOOL,
            presentAction: "kontrol.approval.present",
            acknowledgeAction: "kontrol.approval.acknowledge",
            decideAction: "tui.select_permission",
            presentationRequired: presentation?.presentationRequired ?? true,
            directAcpBypassForbidden: true,
          },
        }),
      ];
    }

    case "approval.resolved":
    case "policy.approval.provided":
    case "policy.approval_resolved":
    case "policy.approval.cancelled":
    case "approval.cancelled": {
      const approvalId = asString(payload.approvalId) ?? event.id;
      const isCancelled = event.type === "policy.approval.cancelled" || event.type === "approval.cancelled" || payload.status === "cancelled";
      return [
        makeAction(event, agent, "approval.close", {
          request_id: approvalId,
          approvalId,
          decision: isCancelled ? "cancel" : (asString(payload.decision) ?? asString(payload.status) ?? "resolved"),
          ...(isCancelled ? { option_id: null, effect: null, status: "cancelled" } : {}),
          ...(!isCancelled && asString(payload.optionId) ? { option_id: payload.optionId } : {}),
          ...(!isCancelled && asString(payload.scope) ? { scope: payload.scope } : {}),
          ...(!isCancelled && asString(payload.status) ? { status: payload.status } : {}),
          ...(asString(payload.reason) ? { reason: payload.reason } : {}),
          ...(asString(payload.reviewerId) ? { reviewerId: payload.reviewerId } : {}),
        }),
      ];
    }

    case "worker.turn.completed":
    case "worker.turn.completed_review_submitted":
    case "review.submitted":
      return [
        makeAction(event, agent, "chat.close", {
          reason: "review_submitted",
          ...(asString(payload.submissionId) ? { submissionId: payload.submissionId } : {}),
        }),
        makeAction(event, agent, "status.update", {
          phase: "awaiting_review",
          ...(asString(payload.submissionId) ? { submissionId: payload.submissionId } : {}),
          ...(asString(payload.diffSha256) ? { diffSha256: payload.diffSha256 } : {}),
          ...(typeof payload.reviewEpoch === "number" ? { reviewEpoch: payload.reviewEpoch } : {}),
        }),
      ];

    // Real writer (`src/review-workflow.ts`) emits: feedbackId, submissionId,
    // reviewedDiffHash, verdict, comments, requiredActions, allowedNextActions, reviewerId.
    case "review.feedback.provided": {
      const verdict = asString(payload.verdict) ?? asString(payload.decision) ?? "unknown";
      const comments = asString(payload.comments) ?? asString(payload.feedback);
      return [
        makeAction(event, agent, "status.update", {
          phase: "review_feedback",
          verdict,
          ...(comments ? { comments } : {}),
          ...(asString(payload.feedbackId) ? { feedbackId: payload.feedbackId } : {}),
          ...(asString(payload.submissionId) ? { submissionId: payload.submissionId } : {}),
          ...(asString(payload.reviewedDiffHash) ? { reviewedDiffHash: payload.reviewedDiffHash } : {}),
          ...(typeof payload.reviewEpoch === "number" ? { reviewEpoch: payload.reviewEpoch } : {}),
          ...(Array.isArray(payload.requiredActions) ? { requiredActions: payload.requiredActions } : {}),
          ...(Array.isArray(payload.allowedNextActions) ? { allowedNextActions: payload.allowedNextActions } : {}),
          ...(asString(payload.reviewerId) ? { reviewerId: payload.reviewerId } : {}),
        }),
      ];
    }

    case "agent.run.cancellation_requested":
      return [
        makeAction(event, agent, "status.update", {
          phase: "cancelling",
          terminal: false,
          ...(asString(payload.cancellationRequestId) ? { cancellationRequestId: payload.cancellationRequestId } : {}),
          ...(asString(payload.reason) ? { reason: payload.reason } : {}),
        }),
      ];

    case "worker.attempt.failed":
    case "worker.attempt.exited":
      // Non-terminal when a durable review remains open: MUST NOT close the
      // logical work session or mark terminal=true.
      return [
        makeAction(event, agent, "status.update", {
          phase: "worker_attempt_detached",
          eventType: event.type,
          terminal: false,
          resumable: payload.resumable !== false,
          ...(typeof payload.attemptNumber === "number" ? { attemptNumber: payload.attemptNumber } : {}),
          ...(asString(payload.reason) ? { reason: payload.reason } : {}),
        }),
      ];

    case "agent.dispatch.uncertain":
      return [
        makeAction(event, agent, "status.update", {
          phase: "dispatch_uncertain",
          reconciliationRequired: true,
          terminal: false,
          ...(asString(payload.reason) ? { reason: payload.reason } : {}),
          ...(asString(payload.dispatchIdempotencyKey) ? { dispatchIdempotencyKey: payload.dispatchIdempotencyKey } : {}),
        }),
      ];

    case "agent.dispatch.failed": {
      const reason = asString(payload.reason) ?? asString(payload.error) ?? "Agent dispatch failed";
      return [
        makeAction(event, agent, "error.append", {
          code: "dispatch_failed",
          message: reason,
        }),
        makeAction(event, agent, "status.update", {
          phase: "dispatch_failed",
          terminal: false,
          reason,
        }),
      ];
    }

    case "agent.run.approved":
      return [
        makeAction(event, agent, "chat.close", { reason: "approved" }),
        makeAction(event, agent, "session.lifecycle", {
          state: "approved",
          terminal: true,
          successful: true,
        }),
      ];

    case "agent.run.completed":
      return [
        makeAction(event, agent, "chat.close", { reason: "completed" }),
        makeAction(event, agent, "session.lifecycle", {
          state: "completed",
          terminal: true,
          successful: true,
        }),
      ];

    case "agent.run.rejected":
      return [
        makeAction(event, agent, "chat.close", { reason: "rejected" }),
        makeAction(event, agent, "session.lifecycle", {
          state: "rejected",
          terminal: true,
          successful: false,
          ...(asString(payload.reason) ? { reason: payload.reason } : {}),
        }),
      ];

    case "agent.run.cancelled":
      return [
        makeAction(event, agent, "chat.close", { reason: "cancelled" }),
        makeAction(event, agent, "session.lifecycle", {
          state: "cancelled",
          terminal: true,
          successful: false,
          ...(asString(payload.reason) ? { reason: payload.reason } : {}),
        }),
      ];

    case "agent.run.failed_protocol": {
      const message =
        asString(payload.reason)
        ?? asString(payload.error)
        ?? asString(payload.message)
        ?? "Worker protocol failure";
      return [
        makeAction(event, agent, "error.append", {
          code: "failed_protocol",
          message,
        }),
        makeAction(event, agent, "session.lifecycle", {
          state: "failed_protocol",
          terminal: true,
          successful: false,
          reason: message,
        }),
      ];
    }

    case "agent.run.failed": {
      const evidence = asRecord(payload.workerFailureEvidence);
      const message =
        asString(payload.reason)
        ?? asString(evidence?.reason)
        ?? asString(payload.error)
        ?? asString(payload.message)
        ?? "Worker run failed";
      const signal = asString(evidence?.signal);
      return [
        makeAction(event, agent, "error.append", {
          code: asString(evidence?.category) ?? "worker_failure",
          message,
          ...(typeof evidence?.exitCode === "number" ? { exitCode: evidence.exitCode } : {}),
          ...(signal ? { signal } : {}),
        }),
        makeAction(event, agent, "session.lifecycle", {
          state: "failed",
          terminal: true,
          successful: false,
          reason: message,
        }),
      ];
    }

    case "agent.run.transcript_checkpoint":
      // Explicit telemetry-compaction marker so hosts never mistake a
      // compacted event_log window for complete transcript replay.
      return [
        makeAction(event, agent, "status.update", {
          phase: "transcript_compacted",
          history_truncated: true,
          transcript_compacted: true,
          compacted: payload.compacted !== false,
          ...(typeof payload.originalTelemetryCount === "number"
            ? { originalTelemetryCount: payload.originalTelemetryCount }
            : {}),
          ...(asString(payload.cutoff) ? { cutoff: payload.cutoff } : {}),
          ...(asString(payload.compactedAt) ? { compactedAt: payload.compactedAt } : {}),
        }),
      ];

    case "agent.message.posted": {
      const text = asString(payload.body) ?? asString(payload.message) ?? asString(payload.summary) ?? "";
      return [
        makeAction(event, agent, "chat.append", {
          role: "assistant",
          text,
          ...(asString(payload.messageId) ? { messageId: payload.messageId } : {}),
          ...(asString(payload.kind) ? { messageKind: payload.kind } : {}),
        }),
      ];
    }

    case "reviewer.message.posted": {
      const text = asString(payload.body) ?? asString(payload.title);
      if (text) {
        return [
          makeAction(event, agent, "chat.append", {
            role: "user",
            text,
            ...(asString(payload.messageId) ? { messageId: payload.messageId } : {}),
            ...(asString(payload.kind) ? { messageKind: payload.kind } : {}),
          }),
        ];
      }
      return [
        makeAction(event, agent, "status.update", {
          phase: "reviewer_message_posted",
          ...(asString(payload.messageId) ? { messageId: payload.messageId } : {}),
          ...(asString(payload.kind) ? { messageKind: payload.kind } : {}),
        }),
      ];
    }

    // Real writer (`src/bridge/message-tools.ts`) emits `agent.message.reply_accepted`
    // with `replyBody`, `replyId`, `replyRevision`, `status`, `destinationAgentId`, `destinationAgentName`.
    case "agent.message.reply_accepted": {
      const text = asString(payload.replyBody) ?? asString(payload.reply) ?? asString(payload.body) ?? "";
      return [
        makeAction(event, agent, "chat.append", {
          role: "user",
          text,
          ...(asString(payload.messageId) ? { messageId: payload.messageId } : {}),
          ...(asString(payload.replyId) ? { replyId: payload.replyId } : {}),
          ...(typeof payload.replyRevision === "number" ? { replyRevision: payload.replyRevision } : {}),
          ...(asString(payload.status) ? { deliveryStatus: payload.status } : {}),
          ...(asString(payload.destinationAgentId) ? { destinationAgentId: payload.destinationAgentId } : {}),
          ...(asString(payload.destinationAgentName) ? { destinationAgentName: payload.destinationAgentName } : {}),
          ...(asString(payload.replyToKind) ? { replyToKind: payload.replyToKind } : {}),
        }),
      ];
    }

    // Real writer emits `{ messageId, replyToKind }` without body text; do NOT
    // manufacture a blank user chat message.
    case "agent.message.resolved":
      return [
        makeAction(event, agent, "status.update", {
          phase: "agent_message_resolved",
          ...(asString(payload.messageId) ? { messageId: payload.messageId } : {}),
          ...(asString(payload.replyToKind) ? { replyToKind: payload.replyToKind } : {}),
        }),
      ];

    default:
      return [
        makeAction(event, agent, "diagnostic.append", {
          source: "kontrol.event_log",
          eventType: event.type,
        }),
      ];
  }
}

/**
 * Project a batch of Kontrol events and filter them to the caller's
 * negotiated `io.kontrol.nativeSurface` action allowlist.
 */
export function projectKontrolEventsForCapability(
  events: readonly KontrolSurfaceSourceEvent[],
  capability: NativeSurfaceCapability,
  options?: ProjectSurfaceOptions,
): NativeSurfaceAction[] {
  if (capability.surfaceActions.length === 0 || events.length === 0) return [];
  const allowed = new Set<NativeSurfaceActionKind>(capability.surfaceActions);
  const projected: NativeSurfaceAction[] = [];
  for (const event of events) {
    for (const action of projectKontrolEventToNativeSurface(event, options)) {
      if (allowed.has(action.action)) {
        projected.push(action);
      }
    }
  }
  return projected;
}

export interface NativeSurfaceMessageView {
  role: string;
  text: string;
  closed: boolean;
  agent: string;
  agentId?: string;
  runId?: string;
  firstSeq: number;
  lastSeq: number;
  /** Compatibility alias equal to `lastSeq`. */
  seq: number;
}

export interface NativeSurfaceViewState {
  sessionId: string | null;
  agent: string | null;
  lifecycleState: string;
  terminal: boolean;
  historyTruncated: boolean;
  messages: NativeSurfaceMessageView[];
  tools: Record<string, Record<string, unknown>>;
  pendingApprovals: Record<string, Record<string, unknown>>;
  plan: unknown[];
  status: Record<string, unknown>;
  errors: Array<Record<string, unknown>>;
  diagnosticsCount: number;
  lastSeq: number;
}

/**
 * Strictly single-session deterministic reducer for replaying
 * `NativeSurfaceAction[]` from Kontrol's durable `event_log` cursor.
 *
 * Throws if an action belonging to a different `session_id` is applied;
 * use `NativeSurfaceStore` for multiplexed workspace-level streams.
 */
export class NativeSurfaceReducer {
  private boundSessionId: string | null;
  private state: NativeSurfaceViewState;

  constructor(boundSessionId?: string) {
    this.boundSessionId = boundSessionId ?? null;
    this.state = {
      sessionId: this.boundSessionId,
      agent: null,
      lifecycleState: "idle",
      terminal: false,
      historyTruncated: false,
      messages: [],
      tools: {},
      pendingApprovals: {},
      plan: [],
      status: {},
      errors: [],
      diagnosticsCount: 0,
      lastSeq: 0,
    };
  }

  apply(action: NativeSurfaceAction): void {
    if (this.boundSessionId === null) {
      this.boundSessionId = action.session_id;
      this.state.sessionId = action.session_id;
    } else if (action.session_id !== this.boundSessionId) {
      throw new Error(
        `NativeSurfaceReducer is bound to session "${this.boundSessionId}" and rejected foreign session "${action.session_id}". Use NativeSurfaceStore for multi-session streams.`,
      );
    }
    this.state.agent = action.agent;
    if (action.seq > this.state.lastSeq) {
      this.state.lastSeq = action.seq;
    }
    const p = action.payload;
    switch (action.action) {
      case "session.lifecycle":
        if (typeof p.state === "string") this.state.lifecycleState = p.state;
        if (typeof p.terminal === "boolean") this.state.terminal = p.terminal;
        break;
      case "chat.append": {
        const role = typeof p.role === "string" ? p.role : "assistant";
        const text = typeof p.text === "string" ? p.text : "";
        const agentId = typeof p.agentId === "string" ? p.agentId : undefined;
        const runId = typeof p.runId === "string" ? p.runId : undefined;
        const last = this.state.messages[this.state.messages.length - 1];
        if (
          last
          && !last.closed
          && last.role === role
          && last.agent === action.agent
          && last.agentId === agentId
          && last.runId === runId
        ) {
          last.text += text;
          if (action.seq > last.lastSeq) {
            last.lastSeq = action.seq;
            last.seq = action.seq;
          }
        } else {
          this.state.messages.push({
            role,
            text,
            closed: false,
            agent: action.agent,
            ...(agentId ? { agentId } : {}),
            ...(runId ? { runId } : {}),
            firstSeq: action.seq,
            lastSeq: action.seq,
            seq: action.seq,
          });
        }
        break;
      }
      case "chat.close": {
        const last = this.state.messages[this.state.messages.length - 1];
        if (last) last.closed = true;
        break;
      }
      case "tool.upsert": {
        const toolCallId = typeof p.tool_call_id === "string" ? p.tool_call_id : `tool-${action.seq}`;
        const runScope = typeof p.runId === "string" && p.runId.length > 0 ? p.runId : "default";
        const agentScope = typeof p.agentId === "string" && p.agentId.length > 0 ? p.agentId : action.agent;
        const executionKey = `${runScope}:${agentScope}:${toolCallId}`;
        this.state.tools[executionKey] = {
          ...(this.state.tools[executionKey] ?? {}),
          ...p,
          tool_call_id: toolCallId,
          executionKey,
          agent: action.agent,
        };
        break;
      }
      case "approval.open": {
        const id = typeof p.request_id === "string" ? p.request_id : `approval-${action.seq}`;
        this.state.pendingApprovals[id] = { ...p };
        break;
      }
      case "approval.close": {
        const id = typeof p.request_id === "string" ? p.request_id : "";
        if (id) delete this.state.pendingApprovals[id];
        break;
      }
      case "plan.replace":
        this.state.plan = Array.isArray(p.entries) ? [...p.entries] : [];
        break;
      case "status.update":
        if (p.history_truncated === true || p.transcript_compacted === true) {
          this.state.historyTruncated = true;
        }
        this.state.status = { ...this.state.status, ...p };
        break;
      case "error.append":
        this.state.errors.push({ ...p });
        break;
      case "diagnostic.append":
        this.state.diagnosticsCount += 1;
        break;
      default:
        break;
    }
  }

  snapshot(): NativeSurfaceViewState {
    return {
      ...this.state,
      messages: this.state.messages.map((m) => ({ ...m })),
      tools: Object.fromEntries(Object.entries(this.state.tools).map(([k, v]) => [k, { ...v }])),
      pendingApprovals: Object.fromEntries(Object.entries(this.state.pendingApprovals).map(([k, v]) => [k, { ...v }])),
      plan: [...this.state.plan],
      status: { ...this.state.status },
      errors: this.state.errors.map((e) => ({ ...e })),
    };
  }
}

/**
 * Multi-session isolated view store for multiplexed `await_workspace_events`
 * streams. Keeps one `NativeSurfaceReducer` per `session_id` so concurrent
 * sessions never merge messages, overwrite matching `tool_call_id`s, or share
 * approvals, plans, or terminal states.
 */
export class NativeSurfaceStore {
  private readonly sessions = new Map<string, NativeSurfaceReducer>();

  apply(action: NativeSurfaceAction): void {
    let reducer = this.sessions.get(action.session_id);
    if (!reducer) {
      reducer = new NativeSurfaceReducer(action.session_id);
      this.sessions.set(action.session_id, reducer);
    }
    reducer.apply(action);
  }

  applyMany(actions: readonly NativeSurfaceAction[]): void {
    for (const action of actions) {
      this.apply(action);
    }
  }

  sessionIds(): string[] {
    return [...this.sessions.keys()];
  }

  getSession(sessionId: string): NativeSurfaceViewState | undefined {
    return this.sessions.get(sessionId)?.snapshot();
  }

  snapshot(): Record<string, NativeSurfaceViewState> {
    const out: Record<string, NativeSurfaceViewState> = {};
    for (const [sessionId, reducer] of this.sessions.entries()) {
      out[sessionId] = reducer.snapshot();
    }
    return out;
  }
}
