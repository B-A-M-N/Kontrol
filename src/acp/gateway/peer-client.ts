/**
 * Low-level ACP peer HTTP dispatch, execution-receipt correlation,
 * and idempotency-key dispatch lookup.
 */
import { createHash } from "node:crypto";
import { z } from "zod/v4";
import { validatePeerExecutionIdentity } from "../../review-thread/worker-execution-identity.js";
import {
  AcpDispatchError,
  authHeadersForAgent,
  dispatchFailureCertainty,
  getAcpTimeout,
} from "./endpoint-policy.js";

export interface PeerDispatchResult {
  status: number;
  body: Record<string, unknown>;
  text: string;
  executionReceipt?: ReadOnlyExecutionReceipt;
  executionIdentityJson?: string;
  executionIdentitySha256?: string;
}

export interface ReadOnlyExecutionReceipt {
  mode: "read_only_audit" | "bounded_file_write";
  execution_grant: Record<string, unknown>;
  issuer: "kontrol";
  work_session_id: string;
  workspace_session_id: string;
  parent_run_id: string;
  remote_run_id: string;
  attempt_number: number;
  dispatch_idempotency_key: string;
  grant_expires_at: number;
  grant_fingerprint: string;
  network_policy: "disabled" | "host";
  confinement: "bubblewrap-read-only-workspace-no-network" | "bubblewrap-read-only-workspace-host-network";
}

export const readOnlyExecutionReceiptSchema = z.object({
  mode: z.enum(["read_only_audit", "bounded_file_write"]),
  execution_grant: z.record(z.string(), z.unknown()),
  issuer: z.literal("kontrol"),
  work_session_id: z.string().min(1),
  workspace_session_id: z.string().min(1),
  parent_run_id: z.string().min(1),
  remote_run_id: z.string().min(1),
  attempt_number: z.number().int().positive(),
  dispatch_idempotency_key: z.string().min(1),
  grant_expires_at: z.number().int().positive(),
  grant_fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  network_policy: z.enum(["disabled", "host"]),
  confinement: z.enum(["bubblewrap-read-only-workspace-no-network", "bubblewrap-read-only-workspace-host-network"]),
}).strict();

function correlateExecutionReceipt(
  value: unknown,
  requestBody: Record<string, unknown>,
  remoteRunId: string,
  grantField: "read_only_execution_grant" | "bounded_file_write_grant",
  expectedMode: ReadOnlyExecutionReceipt["mode"],
): ReadOnlyExecutionReceipt | undefined {
  const grant = requestBody[grantField];
  if (!grant || typeof grant !== "object" || Array.isArray(grant)) return undefined;
  const claims = grant as Record<string, unknown>;
  const signature = claims.signature;
  if (typeof signature !== "string" || typeof claims.expiresAt !== "number") return undefined;
  const parsed = readOnlyExecutionReceiptSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const receipt = parsed.data;
  if (receipt.mode !== expectedMode || JSON.stringify(receipt.execution_grant) !== JSON.stringify(claims)) return undefined;
  const grantFingerprint = createHash("sha256").update(signature).digest("hex");
  if (receipt.work_session_id !== requestBody.session_id
    || receipt.workspace_session_id !== requestBody.workspace_session_id
    || receipt.parent_run_id !== requestBody.parent_run_id
    || receipt.remote_run_id !== remoteRunId
    || receipt.attempt_number !== requestBody.attempt_number
    || receipt.dispatch_idempotency_key !== requestBody.dispatch_idempotency_key
    || receipt.grant_expires_at !== claims.expiresAt
    || receipt.grant_fingerprint !== grantFingerprint
    || receipt.network_policy !== claims.networkPolicy
    || receipt.confinement !== (claims.networkPolicy === "host"
      ? "bubblewrap-read-only-workspace-host-network"
      : "bubblewrap-read-only-workspace-no-network")) return undefined;
  return receipt;
}

export async function dispatchToPeer(params: {
  agentUrl: string;
  adapterSecret?: string;
  body: Record<string, unknown>;
  timeoutMs?: number;
  expectedAgentId?: string;
}): Promise<PeerDispatchResult> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  Object.assign(headers, authHeadersForAgent(params.agentUrl, params.adapterSecret));

  let response: Response;
  try {
    response = await fetch(params.agentUrl.replace(/\/+$/, "") + "/runs", {
      method: "POST",
      headers,
      body: JSON.stringify(params.body),
      signal: AbortSignal.timeout(params.timeoutMs ?? getAcpTimeout()),
    });
  } catch (error) {
    throw new AcpDispatchError(
      error instanceof Error ? error.message : String(error),
      dispatchFailureCertainty(error),
      undefined,
      undefined,
      { cause: error },
    );
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw new AcpDispatchError(
      `ACP response body was interrupted after HTTP ${response.status}.`,
      "uncertain",
      response.status,
      undefined,
      { cause: error },
    );
  }
  let parsed: Record<string, unknown> | undefined;
  if (text) {
    try {
      const value: unknown = JSON.parse(text);
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    } catch {
      parsed = undefined;
    }
  }
  if (!response.ok) {
    const code = typeof parsed?.error === "object" && parsed.error && "code" in parsed.error
      && typeof (parsed.error as { code?: unknown }).code === "string"
      ? (parsed.error as { code: string }).code
      : undefined;
    const sessionId = typeof params.body.session_id === "string" ? params.body.session_id : undefined;
    const dispatchKey = typeof params.body.dispatch_idempotency_key === "string" ? params.body.dispatch_idempotency_key : undefined;
    const duplicateRemoteRunId = typeof parsed?.remote_run_id === "string" ? parsed.remote_run_id
      : typeof parsed?.run_id === "string" ? parsed.run_id : undefined;
    const grantField = params.body.read_only_execution_grant !== undefined
      ? "read_only_execution_grant"
      : params.body.bounded_file_write_grant !== undefined ? "bounded_file_write_grant" : undefined;
    const executionMode = grantField === "read_only_execution_grant" ? "read_only_audit"
      : grantField === "bounded_file_write_grant" ? "bounded_file_write" : undefined;
    const duplicateExecutionReceipt = duplicateRemoteRunId && grantField && executionMode
      ? correlateExecutionReceipt(parsed?.execution_receipt, params.body, duplicateRemoteRunId, grantField, executionMode)
      : undefined;
    const duplicateIsCorrelated = response.status === 409
      && code === "duplicate_session"
      && Boolean(duplicateRemoteRunId)
      && (!sessionId || parsed?.work_session_id === sessionId)
      && (!dispatchKey || parsed?.dispatch_idempotency_key === dispatchKey)
      && (grantField === undefined || Boolean(duplicateExecutionReceipt));
    if (duplicateIsCorrelated && parsed) {
      parsed = {
        ...parsed,
        run_id: duplicateRemoteRunId,
        remote_run_id: duplicateRemoteRunId,
        accepted: true,
        status: "running",
      };
      return { status: response.status, body: parsed, text, executionReceipt: duplicateExecutionReceipt };
    }
    if (
      response.status === 409
      && code === "source_attempt_active"
      && parsed?.authoritatively_unstarted === true
    ) {
      throw new AcpDispatchError(
        `ACP request deferred (409) source_attempt_active: ${text.slice(0, 500) || "source attempt still active"}`,
        "rejected",
        response.status,
        "source_attempt_active",
      );
    }
    const certainty = code === "workspace_lease_lost"
      || code === "dispatch_receipt_capacity"
      || code === "execution_affinity_mismatch"
      ? "rejected"
      : response.status >= 400 && response.status < 500
        && ![408, 409, 425, 429].includes(response.status)
        ? "rejected"
        : "uncertain";
    throw new AcpDispatchError(
      `ACP request failed (${response.status})${code ? ` ${code}` : ""}: ${text.slice(0, 500) || "unknown"}`,
      certainty,
      response.status,
      code,
    );
  }
  const acceptedResponse = z.object({
    run_id: z.string().trim().min(1),
    remote_run_id: z.string().trim().min(1).optional(),
    accepted: z.literal(true),
    status: z.enum(["accepted", "starting", "running", "completed", "failed", "cancelled"]),
    dispatch_idempotency_key: z.string().min(1).optional(),
  }).passthrough().safeParse(parsed);
  if (!acceptedResponse.success) {
    throw new AcpDispatchError(
      `ACP peer returned a malformed successful acceptance response (${response.status}); dispatch outcome is uncertain.`,
      "uncertain",
      response.status,
    );
  }
  const body = acceptedResponse.data as Record<string, unknown>;
  if (body.remote_run_id !== undefined && body.remote_run_id !== body.run_id) {
    throw new AcpDispatchError("ACP peer returned conflicting run_id and remote_run_id values; dispatch outcome is uncertain.", "uncertain", response.status);
  }
  const expectedDispatchKey = params.body.dispatch_idempotency_key;
  if (typeof expectedDispatchKey === "string" && body.dispatch_idempotency_key !== expectedDispatchKey) {
    throw new AcpDispatchError("ACP peer acceptance did not confirm the current dispatch idempotency key; dispatch outcome is uncertain.", "uncertain", response.status);
  }
  const grantField = params.body.read_only_execution_grant !== undefined
    ? "read_only_execution_grant"
    : params.body.bounded_file_write_grant !== undefined ? "bounded_file_write_grant" : undefined;
  const executionMode = grantField === "read_only_execution_grant" ? "read_only_audit"
    : grantField === "bounded_file_write_grant" ? "bounded_file_write" : undefined;
  const executionReceipt = grantField && executionMode
    ? correlateExecutionReceipt(body.execution_receipt, params.body, body.run_id as string, grantField, executionMode)
    : undefined;
  if (grantField && !executionReceipt) {
    throw new AcpDispatchError("ACP peer acceptance did not return a correlated signed execution receipt; dispatch outcome is uncertain.", "uncertain", response.status);
  }
  if (executionReceipt) body.execution_receipt = executionReceipt;
  let executionIdentityJson: string | undefined;
  let executionIdentitySha256: string | undefined;
  if (body.execution_identity !== undefined) {
    const validated = validatePeerExecutionIdentity(body.execution_identity, params.expectedAgentId);
    if (!validated.ok) {
      throw new AcpDispatchError(
        `ACP peer returned invalid execution_identity (${validated.reason}); dispatch outcome is uncertain.`,
        "uncertain",
        response.status,
      );
    }
    executionIdentityJson = validated.identityJson;
    executionIdentitySha256 = validated.identitySha256;
  }
  if (body.status === "accepted" || body.status === "starting") body.status = "running";
  return { status: response.status, body, text, executionReceipt, executionIdentityJson, executionIdentitySha256 };
}

export interface PeerDispatchLookupResult {
  status: "found" | "unstarted" | "unknown";
  remoteRunId?: string;
  executionStatus?: string;
  executionReceipt?: ReadOnlyExecutionReceipt;
  executionIdentityJson?: string;
  executionIdentitySha256?: string;
  executionIdentitySource?: "peer_replay";
}

export async function lookupPeerDispatch(params: {
  agentUrl: string;
  adapterSecret?: string;
  dispatchIdempotencyKey: string;
  expectedAgentId?: string;
  requireExecutionReceipt?: boolean;
  expectedExecutionMode?: ReadOnlyExecutionReceipt["mode"];
  expectedNetworkPolicy?: "disabled" | "host";
  expectedReceipt?: {
    workSessionId?: string;
    workspaceSessionId?: string;
    parentRunId?: string;
    attemptNumber?: number;
    dispatchIdempotencyKey: string;
  };
  timeoutMs?: number;
}): Promise<PeerDispatchLookupResult> {
  const endpoint = `${params.agentUrl.replace(/\/+$/, "")}/runs/by-dispatch-id/${encodeURIComponent(params.dispatchIdempotencyKey)}`;
  const response = await fetch(endpoint, {
    method: "GET",
    headers: authHeadersForAgent(params.agentUrl, params.adapterSecret),
    signal: AbortSignal.timeout(params.timeoutMs ?? 5_000),
  });
  if (response.status === 404 || response.status === 405) return { status: "unknown" };
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try { body = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { /* unknown shape */ }
  if (!response.ok) throw new Error(`ACP dispatch lookup failed (${response.status}): ${text.slice(0, 300)}`);
  if (body.authoritatively_unstarted === true) return { status: "unstarted" };
  const remoteRunId = typeof body.remote_run_id === "string" ? body.remote_run_id
    : typeof body.run_id === "string" ? body.run_id : undefined;
  if (body.accepted === true && remoteRunId) {
    const parsedReceipt = body.execution_receipt === undefined
      ? undefined
      : readOnlyExecutionReceiptSchema.safeParse(body.execution_receipt);
    const executionReceipt = parsedReceipt?.success ? parsedReceipt.data : undefined;
    if (params.requireExecutionReceipt && !executionReceipt) return { status: "unknown" };
    if (body.execution_receipt !== undefined && (!executionReceipt
      || executionReceipt.remote_run_id !== remoteRunId
      || executionReceipt.dispatch_idempotency_key !== params.dispatchIdempotencyKey
      || (params.expectedExecutionMode !== undefined && executionReceipt.mode !== params.expectedExecutionMode)
      || (params.expectedNetworkPolicy !== undefined && executionReceipt.network_policy !== params.expectedNetworkPolicy)
      || (params.expectedReceipt?.workSessionId !== undefined && executionReceipt.work_session_id !== params.expectedReceipt.workSessionId)
      || (params.expectedReceipt?.workspaceSessionId !== undefined && executionReceipt.workspace_session_id !== params.expectedReceipt.workspaceSessionId)
      || (params.expectedReceipt?.parentRunId !== undefined && executionReceipt.parent_run_id !== params.expectedReceipt.parentRunId)
      || (params.expectedReceipt?.attemptNumber !== undefined && executionReceipt.attempt_number !== params.expectedReceipt.attemptNumber))) {
      return { status: "unknown" };
    }
    let executionIdentityJson: string | undefined;
    let executionIdentitySha256: string | undefined;
    if (body.execution_identity !== undefined) {
      const validated = validatePeerExecutionIdentity(body.execution_identity, params.expectedAgentId);
      if (!validated.ok) return { status: "unknown" };
      executionIdentityJson = validated.identityJson;
      executionIdentitySha256 = validated.identitySha256;
    }
    return {
      status: "found",
      remoteRunId,
      executionStatus: typeof body.status === "string" ? body.status : undefined,
      ...(executionReceipt ? { executionReceipt } : {}),
      ...(executionIdentityJson && executionIdentitySha256 ? {
        executionIdentityJson,
        executionIdentitySha256,
        executionIdentitySource: "peer_replay" as const,
      } : {}),
    };
  }
  return { status: "unknown" };
}
