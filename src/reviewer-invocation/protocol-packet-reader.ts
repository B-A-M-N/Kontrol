/**
 * Typed Canonical Protocol Packet Reader (K-WAKE-R4-001, K-WAKE-R4-013).
 *
 * Replaces ad-hoc SQL in `inspection-service.ts` with canonical resource-store
 * reads (`AgentMessageManager`, `SupervisorModelDecisionStore`,
 * `ApprovalRequestManager`), verifies immutable semantic inputs and stored
 * hashes, excludes mutable status fields from canonical content hashes, and
 * validates workspace/work-session ownership before projecting.
 */
import { createHash } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import { createAgentMessageManager, type AgentMessageManager } from "../agent-messages.js";
import { createApprovalRequestManager, type ApprovalRequestManager } from "../approval-requests.js";
import {
  createSupervisorModelDecisionStore,
  type SupervisorModelDecisionStore,
} from "../supervisor-model/decision-store.js";
import type { ReviewerInvocation } from "./types.js";

export type ProtocolPacketReadResult =
  | {
      ok: true;
      canonicalPacket: Record<string, unknown>;
      /** Hash of the underlying canonical resource (e.g., supervisor `inputSha256`). */
      canonicalResourceSha256: string;
      /** Hash of the immutable protocol envelope (excludes mutable status). */
      canonicalPacketSha256: string;
      /** Backwards-compatible alias for canonicalPacketSha256. */
      canonicalSha256: string;
      liveStatus: string;
    }
  | {
      ok: false;
      code: "packet_unavailable" | "packet_integrity_failed" | "resource_scope_mismatch";
      message: string;
    };

export interface InvocationProtocolPacketReader {
  readConsultation(inv: Pick<ReviewerInvocation, "resourceId" | "protocol" | "workSessionId" | "workspaceSessionId">): ProtocolPacketReadResult;
  readSupervisorDecision(inv: Pick<ReviewerInvocation, "resourceId" | "protocol" | "workSessionId" | "workspaceSessionId">): ProtocolPacketReadResult;
  readApprovalNotice(inv: Pick<ReviewerInvocation, "resourceId" | "protocol" | "workSessionId" | "workspaceSessionId">): ProtocolPacketReadResult;
  readForInvocation(inv: Pick<ReviewerInvocation, "resourceKind" | "resourceId" | "protocol" | "workSessionId" | "workspaceSessionId">): ProtocolPacketReadResult;
}

export function createInvocationProtocolPacketReader(deps: {
  db: DatabaseHandle;
  agentMessages?: AgentMessageManager;
  modelDecisions?: SupervisorModelDecisionStore;
  approvalRequests?: ApprovalRequestManager;
}): InvocationProtocolPacketReader {
  const agentMessages = deps.agentMessages ?? createAgentMessageManager(deps.db);
  const modelDecisions = deps.modelDecisions ?? createSupervisorModelDecisionStore(deps.db);
  const approvalRequests = deps.approvalRequests ?? createApprovalRequestManager(deps.db);

  function readConsultation(
    inv: Pick<ReviewerInvocation, "resourceId" | "protocol" | "workSessionId" | "workspaceSessionId">,
  ): ProtocolPacketReadResult {
    if (!inv.resourceId) {
      return { ok: false, code: "packet_unavailable", message: "Consultation invocation is missing canonical resourceId." };
    }
    const msg = agentMessages.get(inv.resourceId);
    if (!msg) {
      return { ok: false, code: "packet_unavailable", message: `Agent consultation message ${inv.resourceId} not found.` };
    }
    if (msg.workSessionId !== inv.workSessionId) {
      return {
        ok: false,
        code: "resource_scope_mismatch",
        message: `Agent consultation message ${inv.resourceId} does not belong to work session ${inv.workSessionId}.`,
      };
    }
    // Immutable semantic payload (excludes mutable `status` / `resolvedAt`).
    const canonicalPacket: Record<string, unknown> = {
      version: 1,
      protocol: inv.protocol,
      resourceKind: "consultation",
      agentMessageId: msg.id,
      workSessionId: msg.workSessionId,
      workspaceSessionId: inv.workspaceSessionId,
      ...(msg.runId ? { runId: msg.runId } : {}),
      kind: msg.kind,
      author: msg.author ?? null,
      title: msg.title ?? null,
      body: msg.body ?? null,
      ...(msg.data ? { data: msg.data } : {}),
      createdAt: msg.createdAt,
    };
    const canonicalPacketSha256 = createHash("sha256").update(JSON.stringify(canonicalPacket)).digest("hex");
    return {
      ok: true,
      canonicalPacket,
      canonicalResourceSha256: canonicalPacketSha256,
      canonicalPacketSha256,
      canonicalSha256: canonicalPacketSha256,
      liveStatus: msg.status,
    };
  }

  function readSupervisorDecision(
    inv: Pick<ReviewerInvocation, "resourceId" | "protocol" | "workSessionId" | "workspaceSessionId">,
  ): ProtocolPacketReadResult {
    if (!inv.resourceId) {
      return { ok: false, code: "packet_unavailable", message: "Supervisor decision invocation is missing canonical resourceId." };
    }
    const dec = modelDecisions.getById(inv.resourceId);
    if (!dec) {
      return { ok: false, code: "packet_unavailable", message: `Supervisor decision record ${inv.resourceId} not found.` };
    }
    if (dec.workSessionId !== inv.workSessionId) {
      return {
        ok: false,
        code: "resource_scope_mismatch",
        message: `Supervisor decision ${inv.resourceId} does not belong to work session ${inv.workSessionId}.`,
      };
    }
    const persistedInput = modelDecisions.getPersistedInput(dec.id);
    if (!persistedInput || !persistedInput.canonicalInputJson) {
      return {
        ok: false,
        code: "packet_unavailable",
        message: `Persisted immutable supervisor evaluation input for decision ${dec.id} is missing.`,
      };
    }
    const actualInputSha = createHash("sha256").update(persistedInput.canonicalInputJson).digest("hex");
    if (actualInputSha !== dec.inputSha256 || persistedInput.inputSha256 !== dec.inputSha256) {
      return {
        ok: false,
        code: "packet_integrity_failed",
        message: `Persisted supervisor evaluation input hash mismatch for decision ${dec.id}.`,
      };
    }
    let evaluationInput: unknown;
    try {
      evaluationInput = JSON.parse(persistedInput.canonicalInputJson);
    } catch {
      return {
        ok: false,
        code: "packet_integrity_failed",
        message: `Persisted supervisor evaluation input for decision ${dec.id} is not valid JSON.`,
      };
    }
    // Immutable semantic payload (excludes mutable `dispatchState`).
    const canonicalPacket: Record<string, unknown> = {
      version: 1,
      protocol: inv.protocol,
      resourceKind: "supervisor_decision",
      decisionId: dec.id,
      supervisorRunId: dec.supervisorRunId,
      missionId: dec.missionId,
      supervisorRevision: dec.supervisorRevision,
      cycleNumber: dec.cycleNumber,
      submissionId: dec.submissionId,
      reviewEpoch: dec.reviewEpoch,
      inputSha256: dec.inputSha256,
      evaluationInput,
    };
    const canonicalPacketSha256 = createHash("sha256").update(JSON.stringify(canonicalPacket)).digest("hex");
    return {
      ok: true,
      canonicalPacket,
      canonicalResourceSha256: dec.inputSha256,
      canonicalPacketSha256,
      canonicalSha256: canonicalPacketSha256,
      liveStatus: dec.dispatchState,
    };
  }

  function readApprovalNotice(
    inv: Pick<ReviewerInvocation, "resourceId" | "protocol" | "workSessionId" | "workspaceSessionId">,
  ): ProtocolPacketReadResult {
    if (!inv.resourceId) {
      return { ok: false, code: "packet_unavailable", message: "Approval notice invocation is missing canonical approvalId (resourceId)." };
    }
    const appr = approvalRequests.get(inv.resourceId);
    if (!appr) {
      return { ok: false, code: "packet_unavailable", message: `Approval request ${inv.resourceId} not found.` };
    }
    if (appr.workspaceSessionId !== inv.workspaceSessionId) {
      return {
        ok: false,
        code: "resource_scope_mismatch",
        message: `Approval request ${inv.resourceId} belongs to a different workspace.`,
      };
    }
    if (appr.workSessionId && appr.workSessionId !== inv.workSessionId) {
      return {
        ok: false,
        code: "resource_scope_mismatch",
        message: `Approval request ${inv.resourceId} belongs to a different work session.`,
      };
    }
    // Safe redacted approval-notice projection (excludes mutable `status` from canonical hash).
    const canonicalPacket: Record<string, unknown> = {
      version: 1,
      protocol: inv.protocol,
      resourceKind: "approval_notice",
      approvalId: appr.approvalId,
      workSessionId: appr.workSessionId ?? inv.workSessionId,
      workspaceSessionId: appr.workspaceSessionId,
      kind: appr.kind,
      tool: appr.tool ?? null,
      risk: appr.risk ?? null,
      title: appr.title,
      description: appr.description ?? null,
      createdAt: appr.createdAt,
      ...(appr.expiresAt ? { expiresAt: appr.expiresAt } : {}),
      noticeOnly: true,
    };
    const canonicalPacketSha256 = createHash("sha256").update(JSON.stringify(canonicalPacket)).digest("hex");
    return {
      ok: true,
      canonicalPacket,
      canonicalResourceSha256: canonicalPacketSha256,
      canonicalPacketSha256,
      canonicalSha256: canonicalPacketSha256,
      liveStatus: appr.status,
    };
  }

  function readForInvocation(
    inv: Pick<ReviewerInvocation, "resourceKind" | "resourceId" | "protocol" | "workSessionId" | "workspaceSessionId">,
  ): ProtocolPacketReadResult {
    if (inv.resourceKind === "consultation") return readConsultation(inv);
    if (inv.resourceKind === "supervisor_decision") return readSupervisorDecision(inv);
    if (inv.resourceKind === "approval_notice") return readApprovalNotice(inv);
    return { ok: false, code: "packet_unavailable", message: `Unsupported non-review resourceKind "${inv.resourceKind}".` };
  }

  return {
    readConsultation,
    readSupervisorDecision,
    readApprovalNotice,
    readForInvocation,
  };
}
