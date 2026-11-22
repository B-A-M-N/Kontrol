/**
 * Pure TypeScript projector from Kontrol durable `event_log` rows into
 * `acp-native-surface` v2 `SurfaceAction` envelopes.
 *
 * Kontrol remains the sole transport, persistence, review, and approval
 * authority: no subprocesses, no separate JSONL journal, and every
 * `approval.open` action explicitly points back to Kontrol's
 * `provide_policy_approval` control plane.
 */
import type {
  NativeSurfaceAction,
  NativeSurfaceActionKind,
  NativeSurfaceCapability,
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

export interface ProjectSurfaceOptions {
  /** Fallback agent identifier when the event payload omits `agentId`/`agentName`. */
  defaultAgent?: string;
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
  return (
    asString(payload.agentId)
    ?? asString(payload.agentName)
    ?? asString(payload.agent)
    ?? options?.defaultAgent
    ?? "kontrol"
  );
}

function makeAction(
  event: KontrolSurfaceSourceEvent,
  agent: string,
  action: NativeSurfaceActionKind,
  payload: Record<string, unknown>,
): NativeSurfaceAction {
  const seq = Number.isInteger(event.seq) && event.seq >= 1 ? event.seq : 1;
  return {
    action,
    agent,
    session_id: event.sessionId || null,
    payload: {
      ...payload,
      eventId: event.id,
      workSessionId: asString(event.payload.workSessionId) ?? (event.sessionId || undefined),
      ...(asString(event.payload.runId) ? { runId: event.payload.runId } : {}),
    },
    seq,
    at: event.createdAt,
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

  if (kind === "config_option_update") {
    return [
      makeAction(event, agent, "status.update", {
        config_options: Array.isArray(update.configOptions) ? update.configOptions : [],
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
 * `acp-native-surface` v2 `SurfaceAction` objects.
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

  // Raw ACP `session/update` envelope forwarded through Kontrol's event log.
  if (event.type === "agent.run.output_delta" && payload.channel === "session/update") {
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

    case "approval.requested":
    case "policy.approval.requested": {
      const approvalId = asString(payload.approvalId) ?? event.id;
      return [
        makeAction(event, agent, "approval.open", {
          request_id: approvalId,
          approvalId,
          kind: asString(payload.kind) ?? "agent_permission",
          title: asString(payload.title) ?? asString(payload.tool) ?? "Approval requested",
          ...(asString(payload.description) ? { description: payload.description } : {}),
          ...(asString(payload.risk) ? { risk: payload.risk } : {}),
          ...(asString(payload.tool) ? { tool: payload.tool } : {}),
          ...(asString(payload.command) ? { command: payload.command } : {}),
          ...(asString(payload.path) ? { path: payload.path } : {}),
          options: normalizeApprovalOptions(payload.options),
          ...(asString(payload.expiresAt) ? { expiresAt: payload.expiresAt } : {}),
          // Explicit Kontrol authority marker: TUI hosts must respond via
          // Kontrol's `provide_policy_approval` tool, never direct ACP replies.
          authority: {
            owner: "kontrol",
            responseTool: "provide_policy_approval",
            directAcpBypassForbidden: true,
          },
        }),
      ];
    }

    case "approval.resolved":
    case "policy.approval.provided": {
      const approvalId = asString(payload.approvalId) ?? event.id;
      return [
        makeAction(event, agent, "approval.close", {
          request_id: approvalId,
          approvalId,
          decision: asString(payload.decision) ?? asString(payload.status) ?? "resolved",
          ...(asString(payload.optionId) ? { option_id: payload.optionId } : {}),
          ...(asString(payload.status) ? { status: payload.status } : {}),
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
          ...(typeof payload.reviewEpoch === "number" ? { reviewEpoch: payload.reviewEpoch } : {}),
        }),
      ];

    case "review.feedback.provided":
      return [
        makeAction(event, agent, "status.update", {
          phase: "review_feedback",
          decision: asString(payload.decision) ?? "unknown",
          ...(typeof payload.reviewEpoch === "number" ? { reviewEpoch: payload.reviewEpoch } : {}),
          ...(asString(payload.feedback) ? { feedback: payload.feedback } : {}),
        }),
      ];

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

    case "agent.run.failed": {
      const evidence = asRecord(payload.workerFailureEvidence);
      const message =
        asString(payload.reason)
        ?? asString(evidence?.reason)
        ?? asString(payload.error)
        ?? asString(payload.message)
        ?? "Worker run failed";
      return [
        makeAction(event, agent, "error.append", {
          code: asString(evidence?.category) ?? "worker_failure",
          message,
          ...(typeof evidence?.exitCode === "number" ? { exitCode: evidence.exitCode } : {}),
          ...(asString(evidence?.signal) ? { signal: asString(evidence?.signal) } : {}),
        }),
        makeAction(event, agent, "session.lifecycle", {
          state: "failed",
          terminal: true,
          successful: false,
          reason: message,
        }),
      ];
    }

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

    case "agent.message.reply.posted":
    case "agent.message.resolved": {
      const text = asString(payload.reply) ?? asString(payload.body) ?? asString(payload.resolution) ?? "";
      return [
        makeAction(event, agent, "chat.append", {
          role: "user",
          text,
          ...(asString(payload.messageId) ? { messageId: payload.messageId } : {}),
        }),
      ];
    }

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
  if (capability.actions.length === 0 || events.length === 0) return [];
  const allowed = new Set<NativeSurfaceActionKind>(capability.actions);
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

export interface NativeSurfaceViewState {
  sessionId: string | null;
  lifecycleState: string;
  terminal: boolean;
  messages: Array<{ role: string; text: string; closed: boolean }>;
  tools: Record<string, Record<string, unknown>>;
  pendingApprovals: Record<string, Record<string, unknown>>;
  plan: unknown[];
  status: Record<string, unknown>;
  errors: Array<Record<string, unknown>>;
  diagnosticsCount: number;
  lastSeq: number;
}

/**
 * Deterministic in-memory reducer for replaying `NativeSurfaceAction[]`
 * directly from Kontrol's durable `event_log` cursor (no separate JSONL store).
 */
export class NativeSurfaceReducer {
  private state: NativeSurfaceViewState = {
    sessionId: null,
    lifecycleState: "idle",
    terminal: false,
    messages: [],
    tools: {},
    pendingApprovals: {},
    plan: [],
    status: {},
    errors: [],
    diagnosticsCount: 0,
    lastSeq: 0,
  };

  apply(action: NativeSurfaceAction): void {
    if (action.session_id) {
      this.state.sessionId = action.session_id;
    }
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
        const last = this.state.messages[this.state.messages.length - 1];
        if (last && !last.closed && last.role === role) {
          last.text += text;
        } else {
          this.state.messages.push({ role, text, closed: false });
        }
        break;
      }
      case "chat.close": {
        const last = this.state.messages[this.state.messages.length - 1];
        if (last) last.closed = true;
        break;
      }
      case "tool.upsert": {
        const id = typeof p.tool_call_id === "string" ? p.tool_call_id : `tool-${action.seq}`;
        this.state.tools[id] = { ...(this.state.tools[id] ?? {}), ...p };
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
