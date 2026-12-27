/**
 * Shared types, errors, metadata sanitization, and row mappers for the
 * ACP agent registry, run store, and dispatch attempts.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
  brandRunId,
  brandWorkSessionId,
  brandWorkspaceId,
  type RunId,
  type WorkSessionId,
  type WorkspaceId,
} from "../../branded.js";
import type { AcpRunRow, AgentRegistryRow } from "../../db/schema.js";

export interface AgentRegistration {
  name: string;
  url: string;
  description?: string;
  publicKey?: string;
  capabilities?: string[];
  tags?: string[];
  role?: "agent" | "client" | string;
  ttlSeconds?: number;
  runtimeMetadata?: Record<string, unknown>;
  agentId?: string;
  agentCredential?: string;
}

export interface AgentRegistrationResult extends AgentInfo {
  agentCredential?: string;
}

export class AgentRegistrationError extends Error {
  constructor(
    message: string,
    readonly code: "agent_identity_not_found" | "agent_identity_conflict" | "agent_credential_required" | "agent_credential_invalid",
    readonly status = code === "agent_credential_required" ? 409 : code === "agent_identity_not_found" ? 404 : 403,
  ) {
    super(message);
    this.name = "AgentRegistrationError";
  }
}

export function credentialHashMatches(expected: string | null | undefined, presented: string | undefined): boolean {
  if (!expected || !presented) return false;
  const actual = Buffer.from(createHash("sha256").update(presented).digest("hex"), "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

export interface AgentInfo {
  id: string;
  name: string;
  url: string;
  description?: string;
  publicKey?: string;
  capabilities: string[];
  tags: string[];
  role: string;
  lastHeartbeat: string;
  createdAt: string;
  alive: boolean;
}

export type ReportDeliveryState =
  | "execution_completed"
  | "report_partial"
  | "report_delivered"
  | "storage_truncated";

export interface PersistentAcpRun {
  runId: RunId;
  agentName: string;
  agentId?: string;
  workspaceSessionId?: WorkspaceId;
  workSessionId?: WorkSessionId;
  remoteRunId?: string;
  attemptNumber: number;
  scheduledExecutionMode?: string;
  status: string;
  inputTask?: string;
  inputTaskSha256?: string;
  inputPreview?: string;
  outputPreview?: string;
  outputJson?: string;
  reportDeliveryState?: ReportDeliveryState;
  reportDeliveredBytes?: number;
  reportDeliveredRangesJson?: string;
  reportAcknowledgedSha256?: string;
  errorMessage?: string;
  webhookUrl?: string;
  webhookDelivered: boolean;
  lastHeartbeatAt?: string;
  workerLeaseUntil?: string | null;
  createdAt: string;
  finishedAt?: string | null;
}

export interface PersistentAcpDispatchAttempt {
  dispatchIdempotencyKey: string;
  runId: string;
  agentId?: string;
  attemptNumber: number;
  remoteRunId?: string;
  status: string;
  executionIdentityJson?: string;
  executionIdentitySha256?: string;
  executionIdentitySource?: "peer_acceptance" | "peer_replay" | "registry_snapshot" | "legacy";
  createdAt: string;
  updatedAt: string;
}

export function hasConfirmedWorkerAttemptExit(
  run: Pick<PersistentAcpRun, "finishedAt"> & { attemptNumber?: number },
  latestAttempt?: Pick<PersistentAcpDispatchAttempt, "createdAt"> & { attemptNumber?: number; status?: string },
): boolean {
  if (!latestAttempt) return false;
  if (
    run.attemptNumber !== undefined
    && latestAttempt.attemptNumber !== undefined
    && latestAttempt.attemptNumber !== run.attemptNumber
  ) {
    return false;
  }
  if (latestAttempt.status === "uncertain" || latestAttempt.status === "dispatching") {
    return false;
  }
  if (
    latestAttempt.status === "completed"
    || latestAttempt.status === "failed"
    || latestAttempt.status === "cancelled"
  ) {
    return true;
  }
  if (!run.finishedAt) return false;
  const finishedAt = Date.parse(run.finishedAt);
  const attemptStartedAt = Date.parse(latestAttempt.createdAt);
  return Number.isFinite(finishedAt) && Number.isFinite(attemptStartedAt) && attemptStartedAt < finishedAt;
}

export interface AdapterRuntimeMetadata {
  adapter?: string;
  runtimeInstanceId?: string;
  adapterGeneration?: string;
  adapterBuildId?: string;
  adapterContentSha256?: string;
  adapterArtifactPath?: string;
  hermesVersion?: string;
  provider?: string;
  model?: string;
  providerConfigSha256?: string;
  providerGeneration?: string;
  runtimeGeneration?: string;
}

const ADAPTER_METADATA_FIELDS = [
  "adapter", "runtimeInstanceId", "adapterGeneration", "adapterBuildId", "adapterContentSha256", "adapterArtifactPath",
  "hermesVersion", "provider", "model",
  "providerConfigSha256", "providerGeneration", "runtimeGeneration",
] as const;

export function sanitiseAdapterMetadata(raw: unknown): AdapterRuntimeMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const key of ADAPTER_METADATA_FIELDS) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0 && value.length <= 512) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function adapterMetadataSha256(metadata: AdapterRuntimeMetadata): string {
  return createHash("sha256")
    .update(JSON.stringify(Object.fromEntries(Object.entries(metadata).sort(([a], [b]) => a.localeCompare(b)))))
    .digest("hex");
}

export function runUpdateValues(updates: Partial<PersistentAcpRun>): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  if (updates.status !== undefined) values.status = updates.status;
  if (updates.inputTask !== undefined) values.inputTask = updates.inputTask;
  if (updates.inputTaskSha256 !== undefined) values.inputTaskSha256 = updates.inputTaskSha256;
  if (updates.outputPreview !== undefined) values.outputPreview = updates.outputPreview;
  if (updates.outputJson !== undefined) values.outputJson = updates.outputJson;
  if (updates.reportDeliveryState !== undefined) values.reportDeliveryState = updates.reportDeliveryState;
  if (updates.reportDeliveredBytes !== undefined) values.reportDeliveredBytes = updates.reportDeliveredBytes;
  if (updates.reportDeliveredRangesJson !== undefined) values.reportDeliveredRangesJson = updates.reportDeliveredRangesJson;
  if (updates.reportAcknowledgedSha256 !== undefined) values.reportAcknowledgedSha256 = updates.reportAcknowledgedSha256;
  if (updates.errorMessage !== undefined) values.errorMessage = updates.errorMessage;
  if (updates.webhookDelivered !== undefined) values.webhookDelivered = updates.webhookDelivered ? 1 : 0;
  if (Object.prototype.hasOwnProperty.call(updates, "finishedAt")) values.finishedAt = updates.finishedAt ?? null;
  if (updates.remoteRunId !== undefined) values.remoteRunId = updates.remoteRunId;
  if (updates.attemptNumber !== undefined) values.attemptNumber = updates.attemptNumber;
  if (updates.scheduledExecutionMode !== undefined) values.scheduledExecutionMode = updates.scheduledExecutionMode;
  if (updates.lastHeartbeatAt !== undefined) values.lastHeartbeatAt = updates.lastHeartbeatAt;
  if (Object.prototype.hasOwnProperty.call(updates, "workerLeaseUntil")) {
    values.workerLeaseUntil = updates.workerLeaseUntil ?? null;
  }
  return values;
}

export function rowToAgentInfo(row: AgentRegistryRow): AgentInfo {
  const heartbeat = new Date(row.lastHeartbeat);
  const ttl = row.ttlSeconds * 1000;
  const alive = Date.now() - heartbeat.getTime() < ttl;
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    description: row.description ?? undefined,
    publicKey: row.publicKey ?? undefined,
    capabilities: row.capabilitiesJson ? JSON.parse(row.capabilitiesJson) : [],
    tags: row.tags ? row.tags.split(",").filter(Boolean) : [],
    role: row.role ?? "agent",
    lastHeartbeat: row.lastHeartbeat,
    createdAt: row.createdAt,
    alive,
  };
}

export function rowToPersistentRun(row: AcpRunRow): PersistentAcpRun {
  return {
    runId: brandRunId(row.runId),
    agentName: row.agentName,
    agentId: row.agentId ?? undefined,
    workspaceSessionId: row.workspaceSessionId ? brandWorkspaceId(row.workspaceSessionId) : undefined,
    workSessionId: row.workSessionId ? brandWorkSessionId(row.workSessionId) : undefined,
    remoteRunId: row.remoteRunId ?? undefined,
    attemptNumber: row.attemptNumber ?? 1,
    scheduledExecutionMode: row.scheduledExecutionMode ?? undefined,
    status: row.status,
    inputTask: row.inputTask ?? undefined,
    inputTaskSha256: row.inputTaskSha256 ?? undefined,
    inputPreview: row.inputPreview ?? undefined,
    outputPreview: row.outputPreview ?? undefined,
    outputJson: row.outputJson ?? undefined,
    reportDeliveryState: (row.reportDeliveryState as ReportDeliveryState | null | undefined) ?? undefined,
    reportDeliveredBytes: row.reportDeliveredBytes ?? undefined,
    reportDeliveredRangesJson: row.reportDeliveredRangesJson ?? undefined,
    reportAcknowledgedSha256: row.reportAcknowledgedSha256 ?? undefined,
    errorMessage: row.errorMessage ?? undefined,
    webhookUrl: row.webhookUrl ?? undefined,
    webhookDelivered: row.webhookDelivered === 1,
    lastHeartbeatAt: row.lastHeartbeatAt ?? undefined,
    workerLeaseUntil: row.workerLeaseUntil ?? undefined,
    createdAt: row.createdAt,
    finishedAt: row.finishedAt ?? undefined,
  };
}

export interface AgentRegistryManager {
  register(registration: AgentRegistration): AgentRegistrationResult;
  getAgentAdapterMetadata(agentId?: string): AdapterRuntimeMetadata | undefined;
  verifyAgentCredential(agentId: string, presented: string | undefined): boolean;
  rotateAgentCredential(agentId: string, presentedCredential?: string, operatorAuthorized?: boolean): string;
  revokeAgentCredential(agentId: string, presentedCredential?: string, operatorAuthorized?: boolean): void;
  ensure(registration: AgentRegistration): AgentInfo;
  unregister(id: string): void;
  heartbeat(id: string, presentedCredential?: string): boolean;
  get(id: string): AgentInfo | undefined;
  listAlive(): AgentInfo[];
  listAll(): AgentInfo[];
  pruneExpired(): number;
  createRun(input: {
    agentName: string;
    agentId?: string;
    workspaceSessionId?: string;
    workSessionId?: string;
    inputTask?: string;
    inputPreview?: string;
    webhookUrl?: string;
    status?: string;
    remoteRunId?: string;
    attemptNumber?: number;
    scheduledExecutionMode?: string;
  }): PersistentAcpRun;
  updateRun(runId: string, updates: Partial<PersistentAcpRun>): void;
  updateRunIfCurrent(
    runId: string,
    expected: { status: string; attemptNumber: number },
    updates: Partial<PersistentAcpRun>,
  ): boolean;
  getRun(runId: string): PersistentAcpRun | undefined;
  getRunByWorkSessionId(workSessionId: string): PersistentAcpRun | undefined;
  getRunByDispatchIdempotencyKey(key: string): PersistentAcpRun | undefined;
  getDispatchAttemptByIdempotencyKey(key: string): PersistentAcpDispatchAttempt | undefined;
  getLatestDispatchAttemptForRun(runId: string): PersistentAcpDispatchAttempt | undefined;
  getInitialDispatchReservation(reservationKey: string): { workSessionId: string; taskFingerprint: string } | undefined;
  bindInitialDispatchReservation(input: { reservationKey: string; workSessionId: string; taskFingerprint: string }): { workSessionId: string; created: boolean };
  listDispatchAttemptsForRun(runId: string): PersistentAcpDispatchAttempt[];
  beginDispatchAttempt(input: { key: string; runId: string; agentId?: string; attemptNumber: number }): void;
  updateDispatchAttempt(key: string, input: {
    status: string;
    remoteRunId?: string;
    /** Atomically attach a current accepted attempt to a cancelling logical run. */
    attachCancellingRun?: boolean;
    executionIdentityJson?: string;
    executionIdentitySha256?: string;
    executionIdentitySource?: "peer_acceptance" | "peer_replay" | "registry_snapshot" | "legacy";
  }): void;
  listRuns(workspaceSessionId?: string, limit?: number): PersistentAcpRun[];
  enqueueWebhook(runId: string, targetUrl: string, payload: unknown): void;
  processWebhooks(): Promise<number>;
  drain?(): Promise<void>;
  close(): void;
}
