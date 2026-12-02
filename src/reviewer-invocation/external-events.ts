/**
 * O27-002: Authoritative external workflow event envelope persistence and
 * metadata-only payload construction.
 *
 * Uses the existing canonical `dispatch_outbox` table (`reviewer.external_event.ready`)
 * inside the caller's SQLite transaction so:
 * - State transitions and event emission commit or roll back atomically.
 * - Deterministic event IDs (`extevt_<eventId>`) prevent duplicate logical events
 *   across repeated maintenance ticks or idempotent retries.
 * - Passive lifecycle/exception observations NEVER create synthetic reviewer invocations.
 */
import type Database from "better-sqlite3";
import {
  EXTERNAL_WORKFLOW_EVENT_OUTBOX_TYPE,
  SUPPORTED_REVIEWER_EVENT_TYPES,
  type ExternalWorkflowEvent,
  type ExternalWorkflowEventClassification,
  type ReviewerEventType,
} from "./types.js";

const ALLOWED_CLASSIFICATIONS = new Set<ExternalWorkflowEventClassification>([
  "action",
  "lifecycle",
  "exception",
]);

const ALLOWED_PAYLOAD_SCALAR_KEYS = new Set([
  "blockerCode",
  "state",
  "previousState",
  "status",
  "verdict",
  "continuationId",
  "runId",
  "attemptNumber",
  "submissionId",
  "reviewEpoch",
  "handoffId",
  "reasonCode",
]);

function sanitizeMetadataPayload(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_PAYLOAD_SCALAR_KEYS.has(key)) continue;
    if (typeof value === "string") {
      out[key] = value.slice(0, 256);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === "boolean") {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Enqueue an authoritative external workflow event into `dispatch_outbox`
 * inside the caller's active SQLite transaction.
 * Returns true if newly inserted, false if already enqueued (idempotent dedupe).
 */
export function enqueueExternalWorkflowEvent(
  sqlite: Database.Database,
  event: ExternalWorkflowEvent,
): boolean {
  const outboxId = `extevt_${event.eventId}`;
  const sanitized: ExternalWorkflowEvent = {
    eventId: event.eventId,
    eventType: event.eventType,
    classification: event.classification,
    workSessionId: event.workSessionId,
    workspaceSessionId: event.workspaceSessionId,
    aggregateId: event.aggregateId,
    aggregateRevision: event.aggregateRevision,
    occurredAt: event.occurredAt,
    ...(event.invocationId ? { invocationId: event.invocationId } : {}),
    ...(event.routeId ? { routeId: event.routeId } : {}),
    ...(event.routeEpoch !== undefined ? { routeEpoch: event.routeEpoch } : {}),
    ...(event.enrollmentId ? { enrollmentId: event.enrollmentId } : {}),
    ...(event.protocol ? { protocol: event.protocol } : {}),
    payload: sanitizeMetadataPayload(event.payload),
  };
  try {
    const res = sqlite.prepare(`
      insert or ignore into dispatch_outbox (
        id, event_type, aggregate_id, aggregate_revision, payload_json,
        status, attempt_count, failure_count, available_at, created_at
      ) values (?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?)
    `).run(
      outboxId,
      EXTERNAL_WORKFLOW_EVENT_OUTBOX_TYPE,
      sanitized.aggregateId,
      sanitized.aggregateRevision,
      JSON.stringify(sanitized),
      sanitized.occurredAt,
      sanitized.occurredAt,
    );
    return res.changes > 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("no such table: dispatch_outbox")) {
      return false;
    }
    throw err;
  }
}

export function parseExternalWorkflowEvent(raw: unknown): ExternalWorkflowEvent | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const eventId = typeof obj.eventId === "string" ? obj.eventId.trim() : "";
  const eventType = typeof obj.eventType === "string" ? obj.eventType.trim() : "";
  const classification = typeof obj.classification === "string" ? obj.classification.trim() : "";
  const workSessionId = typeof obj.workSessionId === "string" ? obj.workSessionId.trim() : "";
  const workspaceSessionId = typeof obj.workspaceSessionId === "string" ? obj.workspaceSessionId.trim() : "";
  const aggregateId = typeof obj.aggregateId === "string" ? obj.aggregateId.trim() : "";
  const occurredAt = typeof obj.occurredAt === "string" ? obj.occurredAt.trim() : "";
  const aggregateRevision = typeof obj.aggregateRevision === "number" && Number.isFinite(obj.aggregateRevision)
    ? obj.aggregateRevision
    : 0;
  if (
    !eventId
    || !SUPPORTED_REVIEWER_EVENT_TYPES.includes(eventType as ReviewerEventType)
    || !ALLOWED_CLASSIFICATIONS.has(classification as ExternalWorkflowEventClassification)
    || !workSessionId
    || !workspaceSessionId
    || !aggregateId
    || !occurredAt
  ) {
    return undefined;
  }
  const payload = obj.payload && typeof obj.payload === "object" && !Array.isArray(obj.payload)
    ? sanitizeMetadataPayload(obj.payload as Record<string, unknown>)
    : {};
  return {
    eventId,
    eventType: eventType as ReviewerEventType,
    classification: classification as ExternalWorkflowEventClassification,
    workSessionId,
    workspaceSessionId,
    aggregateId,
    aggregateRevision,
    occurredAt,
    ...(typeof obj.invocationId === "string" && obj.invocationId.trim() ? { invocationId: obj.invocationId.trim() } : {}),
    ...(typeof obj.routeId === "string" && obj.routeId.trim() ? { routeId: obj.routeId.trim() } : {}),
    ...(typeof obj.routeEpoch === "number" && Number.isFinite(obj.routeEpoch) ? { routeEpoch: obj.routeEpoch } : {}),
    ...(typeof obj.enrollmentId === "string" && obj.enrollmentId.trim() ? { enrollmentId: obj.enrollmentId.trim() } : {}),
    ...(typeof obj.protocol === "string" && obj.protocol.trim() ? { protocol: obj.protocol.trim() as ExternalWorkflowEvent["protocol"] } : {}),
    payload,
  };
}

/**
 * Strictly metadata-only external event payload. Never includes code, diffs,
 * prompts, credentials, or raw error stacks.
 */
export function buildMetadataOnlyExternalEventPayload(
  event: ExternalWorkflowEvent,
): Record<string, unknown> {
  return {
    eventId: event.eventId,
    eventType: event.eventType,
    classification: event.classification,
    workSessionId: event.workSessionId,
    workspaceId: event.workspaceSessionId,
    aggregateId: event.aggregateId,
    aggregateRevision: event.aggregateRevision,
    occurredAt: event.occurredAt,
    ...(event.invocationId ? { invocationId: event.invocationId } : {}),
    ...(event.routeId ? { routeId: event.routeId } : {}),
    ...(event.routeEpoch !== undefined ? { routeEpoch: event.routeEpoch } : {}),
    ...sanitizeMetadataPayload(event.payload),
  };
}
