/**
 * Authoritative Delivery Settlement Provenance & Historical Replay Authority.
 *
 * Persists an immutable `delivery_settlement_commits` record INSIDE the
 * authoritative settlement SQLite transaction (atomically with review feedback,
 * consultation reply, supervisor decision, or human approval notice settlement).
 *
 * Enforces three strict invariants:
 *  1. Conflicting duplicate commitments on the same deliveryId THROW inside
 *     the transaction and roll back — never silently ignored.
 *  2. Historical replay authorization derives its capability requirement
 *     strictly from persisted provenance (`authorityKind === "delivery_scoped_client"`
 *     or persisted `capabilitySha256`) — NEVER from whether the caller chose to
 *     supply `settlementCapability`.
 *  3. Observed `connectorIdentity`, `provider`, and `settlementMode` are stored
 *     immutably at commit time so qualification certifies observed provenance
 *     rather than reconstructing expected values from configuration.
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

export type SettlementAuthorityKind =
  | "delivery_scoped_client"
  | "authenticated_reviewer";

export interface DeliverySettlementCommit {
  deliveryId: string;
  protocol: SettlementProtocol;
  authorityKind: SettlementAuthorityKind;
  principalId: string;
  connectorIdentity?: string;
  provider?: string;
  settlementMode?: "reviewer_only" | "delivery_scoped_client";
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

interface SettlementCommitRow {
  delivery_id: string;
  protocol: string;
  authority_kind?: string | null;
  principal_id: string;
  connector_identity?: string | null;
  provider?: string | null;
  settlement_mode?: string | null;
  capability_sha256: string | null;
  normalized_request_sha256: string;
  resource_id: string;
  work_session_id: string;
  route_id: string | null;
  route_epoch: number;
  outcome_id: string;
  result_json: string;
  committed_at: string;
}

function rowToCommit(row: SettlementCommitRow): DeliverySettlementCommit {
  const authorityKind: SettlementAuthorityKind =
    row.authority_kind === "delivery_scoped_client" || Boolean(row.capability_sha256)
      ? "delivery_scoped_client"
      : "authenticated_reviewer";
  return {
    deliveryId: row.delivery_id,
    protocol: row.protocol as SettlementProtocol,
    authorityKind,
    principalId: row.principal_id,
    ...(row.connector_identity ? { connectorIdentity: row.connector_identity } : {}),
    ...(row.provider ? { provider: row.provider } : {}),
    ...(row.settlement_mode === "delivery_scoped_client" || row.settlement_mode === "reviewer_only"
      ? { settlementMode: row.settlement_mode }
      : {}),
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

function assertSameSettlementCommit(
  stored: DeliverySettlementCommit,
  requested: Omit<DeliverySettlementCommit, "committedAt">,
): void {
  const same =
    stored.deliveryId === requested.deliveryId
    && stored.protocol === requested.protocol
    && stored.authorityKind === requested.authorityKind
    && stored.principalId === requested.principalId
    && (stored.connectorIdentity ?? undefined) === (requested.connectorIdentity ?? undefined)
    && (stored.provider ?? undefined) === (requested.provider ?? undefined)
    && (stored.settlementMode ?? undefined) === (requested.settlementMode ?? undefined)
    && (stored.capabilitySha256 ?? undefined) === (requested.capabilitySha256 ?? undefined)
    && stored.normalizedRequestSha256 === requested.normalizedRequestSha256
    && stored.resourceId === requested.resourceId
    && stored.workSessionId === requested.workSessionId
    && (stored.routeId ?? undefined) === (requested.routeId ?? undefined)
    && stored.routeEpoch === requested.routeEpoch
    && stored.outcomeId === requested.outcomeId
    && canonicalJson(stored.result) === canonicalJson(requested.result);
  if (!same) {
    throw new Error(
      `settlement_provenance_conflict: Delivery ${requested.deliveryId} already has a conflicting immutable settlement commitment.`,
    );
  }
}

/**
 * Persist an immutable delivery-to-outcome settlement record inside the
 * caller's authoritative SQLite transaction. Throws on any conflicting
 * duplicate commitment so the caller's transaction rolls back atomically.
 */
export function recordDeliverySettlementCommit(
  database: DatabaseHandle,
  commit: Omit<DeliverySettlementCommit, "committedAt" | "authorityKind"> & {
    authorityKind?: SettlementAuthorityKind;
    committedAt?: string;
  },
): { inserted: boolean; commit: DeliverySettlementCommit } {
  const committedAt = commit.committedAt ?? new Date().toISOString();
  const authorityKind: SettlementAuthorityKind =
    commit.authorityKind ?? (commit.capabilitySha256 ? "delivery_scoped_client" : "authenticated_reviewer");
  const normalizedCommit: Omit<DeliverySettlementCommit, "committedAt"> = {
    ...commit,
    authorityKind,
  };
  const resultJson = JSON.stringify(normalizedCommit.result);
  const res = database.sqlite.prepare(`
    insert or ignore into delivery_settlement_commits (
      delivery_id, protocol, authority_kind, principal_id, connector_identity,
      provider, settlement_mode, capability_sha256,
      normalized_request_sha256, resource_id, work_session_id,
      route_id, route_epoch, outcome_id, result_json, committed_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    normalizedCommit.deliveryId,
    normalizedCommit.protocol,
    normalizedCommit.authorityKind,
    normalizedCommit.principalId,
    normalizedCommit.connectorIdentity ?? null,
    normalizedCommit.provider ?? null,
    normalizedCommit.settlementMode ?? null,
    normalizedCommit.capabilitySha256 ?? null,
    normalizedCommit.normalizedRequestSha256,
    normalizedCommit.resourceId,
    normalizedCommit.workSessionId,
    normalizedCommit.routeId ?? null,
    normalizedCommit.routeEpoch,
    normalizedCommit.outcomeId,
    resultJson,
    committedAt,
  );
  const stored = getDeliverySettlementCommit(database, normalizedCommit.deliveryId);
  if (!stored) {
    throw new Error(`Failed to persist delivery settlement provenance for ${normalizedCommit.deliveryId}.`);
  }
  if (res.changes !== 1) {
    assertSameSettlementCommit(stored, normalizedCommit);
  }
  return { inserted: res.changes === 1, commit: stored };
}

export function getDeliverySettlementCommit(
  database: DatabaseHandle,
  deliveryId: string,
): DeliverySettlementCommit | undefined {
  try {
    const row = database.sqlite.prepare(`
      select delivery_id, protocol, authority_kind, principal_id, connector_identity,
             provider, settlement_mode, capability_sha256,
             normalized_request_sha256, resource_id, work_session_id,
             route_id, route_epoch, outcome_id, result_json, committed_at
        from delivery_settlement_commits
       where delivery_id = ?
       limit 1
    `).get(deliveryId) as SettlementCommitRow | undefined;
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
      select delivery_id, protocol, authority_kind, principal_id, connector_identity,
             provider, settlement_mode, capability_sha256,
             normalized_request_sha256, resource_id, work_session_id,
             route_id, route_epoch, outcome_id, result_json, committed_at
        from delivery_settlement_commits
       where work_session_id = ?
         and protocol = ?
       order by committed_at desc
       limit 1
    `).get(workSessionId, protocol) as SettlementCommitRow | undefined;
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
 *
 * Capability requirements are derived EXCLUSIVELY from the persisted
 * `delivery_settlement_commits` authority (`authorityKind === "delivery_scoped_client"`
 * or persisted `capabilitySha256`), NEVER from caller-supplied flags.
 */
export function authorizeHistoricalSettlementReplay(input: {
  database: DatabaseHandle;
  operation: SettlementOperationName;
  deliveryId: string;
  authenticatedPrincipalId?: string;
  authenticatedConnectorIdentity?: string;
  settlementCapability?: string;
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
  const connectorIdentity = input.authenticatedConnectorIdentity?.trim();
  if (commit.connectorIdentity && commit.connectorIdentity !== connectorIdentity) {
    return {
      ok: false,
      kind: "forbidden",
      code: "historical_replay_connector_mismatch",
      message: `Delivery ${input.deliveryId} was settled by connector "${commit.connectorIdentity}" and cannot be replayed by "${connectorIdentity ?? "anonymous"}".`,
    };
  }

  // P0 #2: Derive capability requirement strictly from persisted provenance.
  const requiresCapability = commit.authorityKind === "delivery_scoped_client" || commit.capabilitySha256 !== undefined;
  if (requiresCapability) {
    const cap = typeof input.settlementCapability === "string" ? input.settlementCapability : undefined;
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
