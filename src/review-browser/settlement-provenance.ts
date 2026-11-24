/**
 * Authoritative Delivery Settlement Provenance & Historical Replay Authority.
 *
 * Persists an immutable `delivery_settlement_commits` record INSIDE the
 * authoritative settlement SQLite transaction (atomically with review feedback,
 * consultation reply, supervisor decision, or human approval notice settlement).
 *
 * Enables two guarantees that cannot safely rely on active-route state or fuzzy
 * row matching:
 *  1. Historical result replay after terminal route/thread closure, browser
 *     restart, or route supersession — without weakening active-route guards
 *     for new mutations and without ever re-executing mutations or reopening
 *     closed routes.
 *  2. Exact authoritative crash reconciliation for abandoned pending mutation
 *     receipts, verified by immutable delivery ID, protocol, principal,
 *     capability digest, resource ID, route epoch, and normalized request hash.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import { parseCloudSupervisorDecision } from "../supervisor-model/schema.js";

export type SettlementProtocol =
  | "kontrol.review-browser-prompt.v1"
  | "kontrol.webui-agent-message.v1"
  | "kontrol.webui-supervisor-decision.v1"
  | "kontrol.human-approval-notice.v1";

export type SettlementOperationName =
  | "provide_review_feedback"
  | "resolve_agent_message"
  | "submit_supervisor_decision"
  | "acknowledge_human_approval_notice";

export interface DeliverySettlementCommit {
  deliveryId: string;
  protocol: SettlementProtocol;
  principalId: string;
  capabilitySha256?: string;
  normalizedRequestSha256: string;
  resourceId: string;
  workSessionId: string;
  routeId?: string;
  routeEpoch: number;
  outcomeId: string;
  result: unknown;
  committedAt: string;
}

export function protocolForSettlementOperation(operation: SettlementOperationName): SettlementProtocol {
  switch (operation) {
    case "provide_review_feedback":
      return "kontrol.review-browser-prompt.v1";
    case "resolve_agent_message":
      return "kontrol.webui-agent-message.v1";
    case "submit_supervisor_decision":
      return "kontrol.webui-supervisor-decision.v1";
    case "acknowledge_human_approval_notice":
      return "kontrol.human-approval-notice.v1";
  }
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

const DEFAULT_CHANGES_REQUESTED_ALLOWED_NEXT_ACTIONS = [
  "edit_files",
  "run_commands",
  "resubmit",
] as const;

/**
 * Deterministically normalize a settlement request identically at original
 * commit time, during pending-receipt crash reconciliation, and during
 * historical replay. Never uses omitted-field wildcards.
 */
export function normalizeSettlementRequest(
  operation: SettlementOperationName,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (operation === "provide_review_feedback") {
    const verdict = String(input.verdict ?? "");
    const allowedNextActions = Array.isArray(input.allowedNextActions)
      ? [...input.allowedNextActions]
      : verdict === "changes_requested"
        ? [...DEFAULT_CHANGES_REQUESTED_ALLOWED_NEXT_ACTIONS]
        : [];
    const requiredActions = Array.isArray(input.requiredActions) ? [...input.requiredActions] : [];
    return {
      operation,
      sessionId: String(input.sessionId ?? ""),
      submissionId: String(input.submissionId ?? ""),
      reviewEpoch: typeof input.reviewEpoch === "number" ? input.reviewEpoch : null,
      diffSha256: String(input.diffSha256 ?? ""),
      handoffId: String(input.handoffId ?? ""),
      routeEpoch: typeof input.routeEpoch === "number" ? input.routeEpoch : null,
      verdict,
      comments: typeof input.comments === "string" ? input.comments : "",
      requiredActions,
      allowedNextActions,
      acceptIncompleteCoverage: input.acceptIncompleteCoverage === true,
    };
  }
  if (operation === "resolve_agent_message") {
    return {
      operation,
      sessionId: String(input.sessionId ?? ""),
      messageId: String(input.messageId ?? ""),
      routeEpoch: typeof input.routeEpoch === "number" ? input.routeEpoch : null,
      reply: typeof input.reply === "string" ? input.reply.trim() : "",
    };
  }
  if (operation === "submit_supervisor_decision") {
    const parsed = parseCloudSupervisorDecision({
      decision: input.decision,
      summary: input.summary,
      reasons: input.reasons ?? [],
      findings: input.findings ?? [],
      ...(input.workOrder !== undefined ? { workOrder: input.workOrder } : {}),
      ...(input.routing !== undefined ? { routing: input.routing } : {}),
      ...(input.requestedVerification !== undefined ? { requestedVerification: input.requestedVerification } : {}),
      uncertainty: input.uncertainty ?? [],
    });
    return {
      operation,
      decisionId: String(input.decisionId ?? ""),
      inputSha256: String(input.inputSha256 ?? ""),
      supervisorRevision: typeof input.supervisorRevision === "number" ? input.supervisorRevision : null,
      submissionId: String(input.submissionId ?? ""),
      reviewEpoch: typeof input.reviewEpoch === "number" ? input.reviewEpoch : null,
      normalizedDecision: parsed.ok ? parsed.decision : { invalid: true, decision: input.decision ?? null, summary: input.summary ?? null },
    };
  }
  return {
    operation,
    deliveryId: String(input.deliveryId ?? ""),
    approvalId: String(input.approvalId ?? ""),
  };
}

export function hashNormalizedSettlementRequest(
  operation: SettlementOperationName,
  input: Record<string, unknown>,
): string {
  return sha256Hex(canonicalJson(normalizeSettlementRequest(operation, input)));
}

function rowToCommit(row: {
  delivery_id: string;
  protocol: string;
  principal_id: string;
  capability_sha256: string | null;
  normalized_request_sha256: string;
  resource_id: string;
  work_session_id: string;
  route_id: string | null;
  route_epoch: number;
  outcome_id: string;
  result_json: string;
  committed_at: string;
}): DeliverySettlementCommit {
  return {
    deliveryId: row.delivery_id,
    protocol: row.protocol as SettlementProtocol,
    principalId: row.principal_id,
    ...(row.capability_sha256 ? { capabilitySha256: row.capability_sha256 } : {}),
    normalizedRequestSha256: row.normalized_request_sha256,
    resourceId: row.resource_id,
    workSessionId: row.work_session_id,
    ...(row.route_id ? { routeId: row.route_id } : {}),
    routeEpoch: row.route_epoch,
    outcomeId: row.outcome_id,
    result: JSON.parse(row.result_json),
    committedAt: row.committed_at,
  };
}

/**
 * Persist an immutable delivery-to-outcome settlement record inside the
 * caller's authoritative SQLite transaction.
 */
export function recordDeliverySettlementCommit(
  database: DatabaseHandle,
  commit: Omit<DeliverySettlementCommit, "committedAt"> & { committedAt?: string },
): { inserted: boolean; commit: DeliverySettlementCommit } {
  const committedAt = commit.committedAt ?? new Date().toISOString();
  const resultJson = JSON.stringify(commit.result);
  const res = database.sqlite.prepare(`
    insert or ignore into delivery_settlement_commits (
      delivery_id, protocol, principal_id, capability_sha256,
      normalized_request_sha256, resource_id, work_session_id,
      route_id, route_epoch, outcome_id, result_json, committed_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    commit.deliveryId,
    commit.protocol,
    commit.principalId,
    commit.capabilitySha256 ?? null,
    commit.normalizedRequestSha256,
    commit.resourceId,
    commit.workSessionId,
    commit.routeId ?? null,
    commit.routeEpoch,
    commit.outcomeId,
    resultJson,
    committedAt,
  );
  const stored = getDeliverySettlementCommit(database, commit.deliveryId);
  if (!stored) {
    throw new Error(`Failed to persist delivery settlement provenance for ${commit.deliveryId}.`);
  }
  return { inserted: res.changes === 1, commit: stored };
}

export function getDeliverySettlementCommit(
  database: DatabaseHandle,
  deliveryId: string,
): DeliverySettlementCommit | undefined {
  try {
    const row = database.sqlite.prepare(`
      select delivery_id, protocol, principal_id, capability_sha256,
             normalized_request_sha256, resource_id, work_session_id,
             route_id, route_epoch, outcome_id, result_json, committed_at
        from delivery_settlement_commits
       where delivery_id = ?
       limit 1
    `).get(deliveryId) as Parameters<typeof rowToCommit>[0] | undefined;
    return row ? rowToCommit(row) : undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return undefined;
    throw error;
  }
}

export function findLatestDeliverySettlementCommitForSession(
  database: DatabaseHandle,
  workSessionId: string,
  protocol: SettlementProtocol,
): DeliverySettlementCommit | undefined {
  try {
    const row = database.sqlite.prepare(`
      select delivery_id, protocol, principal_id, capability_sha256,
             normalized_request_sha256, resource_id, work_session_id,
             route_id, route_epoch, outcome_id, result_json, committed_at
        from delivery_settlement_commits
       where work_session_id = ?
         and protocol = ?
       order by committed_at desc
       limit 1
    `).get(workSessionId, protocol) as Parameters<typeof rowToCommit>[0] | undefined;
    return row ? rowToCommit(row) : undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return undefined;
    throw error;
  }
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  return bufA.length > 0 && bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export type HistoricalReplayAuthResult =
  | { ok: true; kind: "replay"; commit: DeliverySettlementCommit }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "conflict"; code: string; message: string }
  | { ok: false; kind: "forbidden"; code: string; message: string };

/**
 * Authorize exact historical settlement replay after route/thread closure,
 * browser restart, or route supersession WITHOUT granting any new mutation
 * authority.
 */
export function authorizeHistoricalSettlementReplay(input: {
  database: DatabaseHandle;
  operation: SettlementOperationName;
  deliveryId: string;
  authenticatedPrincipalId?: string;
  settlementCapability?: string;
  requireCapability: boolean;
  expectedResourceId?: string;
  expectedWorkSessionId?: string;
  expectedRouteEpoch?: number;
  requestInput: Record<string, unknown>;
}): HistoricalReplayAuthResult {
  const commit = getDeliverySettlementCommit(input.database, input.deliveryId);
  if (!commit) return { ok: false, kind: "not_found" };

  const expectedProtocol = protocolForSettlementOperation(input.operation);
  if (commit.protocol !== expectedProtocol) {
    return {
      ok: false,
      kind: "forbidden",
      code: "historical_replay_protocol_mismatch",
      message: `Delivery ${input.deliveryId} was settled under protocol "${commit.protocol}", not "${expectedProtocol}".`,
    };
  }
  const principal = input.authenticatedPrincipalId?.trim();
  if (!principal || commit.principalId !== principal) {
    return {
      ok: false,
      kind: "forbidden",
      code: "historical_replay_principal_mismatch",
      message: `Delivery ${input.deliveryId} was settled by another authenticated principal and cannot be replayed by "${principal ?? "anonymous"}".`,
    };
  }
  if (input.requireCapability) {
    const cap = input.settlementCapability;
    if (!cap || !commit.capabilitySha256) {
      return {
        ok: false,
        kind: "forbidden",
        code: "historical_replay_capability_missing",
        message: `Historical replay for delivery ${input.deliveryId} requires the exact original settlement capability.`,
      };
    }
    const providedCapSha = sha256Hex(cap);
    if (!timingSafeHexEqual(providedCapSha, commit.capabilitySha256)) {
      return {
        ok: false,
        kind: "forbidden",
        code: "historical_replay_capability_invalid",
        message: `Settlement capability does not match the committed delivery ${input.deliveryId}.`,
      };
    }
  }
  if (input.expectedWorkSessionId && commit.workSessionId !== input.expectedWorkSessionId) {
    return {
      ok: false,
      kind: "forbidden",
      code: "historical_replay_session_mismatch",
      message: `Delivery ${input.deliveryId} belongs to another work session.`,
    };
  }
  if (input.expectedResourceId && commit.resourceId !== input.expectedResourceId) {
    return {
      ok: false,
      kind: "forbidden",
      code: "historical_replay_resource_mismatch",
      message: `Delivery ${input.deliveryId} belongs to another resource.`,
    };
  }
  if (input.expectedRouteEpoch !== undefined && commit.routeEpoch !== input.expectedRouteEpoch) {
    return {
      ok: false,
      kind: "forbidden",
      code: "historical_replay_route_epoch_mismatch",
      message: `Delivery ${input.deliveryId} was committed on routeEpoch ${commit.routeEpoch}, not ${input.expectedRouteEpoch}.`,
    };
  }

  const actualRequestSha = hashNormalizedSettlementRequest(input.operation, input.requestInput);
  if (actualRequestSha !== commit.normalizedRequestSha256) {
    return {
      ok: false,
      kind: "conflict",
      code: "historical_replay_request_conflict",
      message: `Conflict: delivery ${input.deliveryId} was already committed with different settlement content.`,
    };
  }

  return { ok: true, kind: "replay", commit };
}
