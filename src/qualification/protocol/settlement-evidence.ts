/**
 * Settlement & admission-generation provenance verification for protocol
 * qualification runs (Q-003, Q-007, Section 8 & 9).
 *
 * Q-007 invariant: The persisted `qualification_runs` admission record is
 * STRICTLY AUTHORITATIVE. Caller-supplied expectations during inspection or
 * finalization can NEVER override the persisted contract; any conflicting
 * caller expectation is rejected immediately with `qualification_subject_mismatch`.
 */
import type { DeliverySettlementCommit } from "../../review-browser/settlement-provenance.js";
import type { WebUiConversationMode } from "../../webui-projects/types.js";
import type { DurableQualificationRecord, WebUiQualificationProtocol } from "./types.js";

export interface CallerQualificationExpectations {
  protocol?: WebUiQualificationProtocol;
  provider?: string;
  conversationMode?: WebUiConversationMode;
  settlementMode?: "reviewer_only" | "delivery_scoped_client";
  returnPathPrincipalId?: string;
  connectorIdentity?: string;
}

export interface SettlementVerificationInput {
  record: DurableQualificationRecord;
  protocol: WebUiQualificationProtocol;
  commit?: DeliverySettlementCommit;
  liveBuildId: string;
  liveToolSurfaceVersion: string;
  callerExpectations?: CallerQualificationExpectations;
}

/**
 * Verify that any caller-supplied expectations strictly agree with the
 * immutable persisted admission record (Q-007).
 */
export function verifyCallerExpectationsMatchAdmission(
  record: DurableQualificationRecord,
  caller?: CallerQualificationExpectations,
): { ok: true } | { ok: false; code: "qualification_subject_mismatch"; detail: string } {
  if (!caller) return { ok: true };
  if (caller.protocol !== undefined && record.protocol && caller.protocol !== record.protocol) {
    return {
      ok: false,
      code: "qualification_subject_mismatch",
      detail: `Caller protocol "${caller.protocol}" conflicts with admitted protocol "${record.protocol}" on ${record.qualificationId}.`,
    };
  }
  if (caller.provider !== undefined && record.provider && caller.provider.trim().toLowerCase() !== record.provider.trim().toLowerCase()) {
    return {
      ok: false,
      code: "qualification_subject_mismatch",
      detail: `Caller provider "${caller.provider}" conflicts with admitted provider "${record.provider}" on ${record.qualificationId}.`,
    };
  }
  if (caller.conversationMode !== undefined && record.conversationMode && caller.conversationMode !== record.conversationMode) {
    return {
      ok: false,
      code: "qualification_subject_mismatch",
      detail: `Caller conversationMode "${caller.conversationMode}" conflicts with admitted conversationMode "${record.conversationMode}" on ${record.qualificationId}.`,
    };
  }
  if (caller.settlementMode !== undefined && record.settlementMode && caller.settlementMode !== record.settlementMode) {
    return {
      ok: false,
      code: "qualification_subject_mismatch",
      detail: `Caller settlementMode "${caller.settlementMode}" conflicts with admitted settlementMode "${record.settlementMode}" on ${record.qualificationId}.`,
    };
  }
  if (
    caller.returnPathPrincipalId !== undefined
    && caller.returnPathPrincipalId.trim() !== ""
    && record.expectedReturnPathPrincipalId
    && caller.returnPathPrincipalId.trim() !== record.expectedReturnPathPrincipalId
  ) {
    return {
      ok: false,
      code: "qualification_subject_mismatch",
      detail: `Caller expectedReturnPathPrincipalId "${caller.returnPathPrincipalId}" conflicts with admitted principal "${record.expectedReturnPathPrincipalId}" on ${record.qualificationId}.`,
    };
  }
  if (
    caller.connectorIdentity !== undefined
    && caller.connectorIdentity.trim() !== ""
    && record.expectedConnectorIdentity
    && caller.connectorIdentity.trim() !== record.expectedConnectorIdentity
  ) {
    return {
      ok: false,
      code: "qualification_subject_mismatch",
      detail: `Caller expectedConnectorIdentity "${caller.connectorIdentity}" conflicts with admitted connector "${record.expectedConnectorIdentity}" on ${record.qualificationId}.`,
    };
  }
  return { ok: true };
}

export function verifyProtocolSettlementEvidence(
  input: SettlementVerificationInput,
): { ok: true } | { ok: false; code: string; detail: string } {
  const { record, protocol, commit, liveBuildId, liveToolSurfaceVersion, callerExpectations } = input;

  // Q-007: Reject any caller attempt to override persisted admission expectations.
  const expectationCheck = verifyCallerExpectationsMatchAdmission(record, callerExpectations);
  if (!expectationCheck.ok) return expectationCheck;

  // Q-003: Reject mixed-build / mixed-generation evidence strictly.
  if (record.admissionBuildId !== liveBuildId) {
    return {
      ok: false,
      code: "mixed_build_qualification_evidence",
      detail: `Qualification ${record.qualificationId} was admitted on build "${record.admissionBuildId}" but finalized on build "${liveBuildId}"; mixed-generation evidence is rejected.`,
    };
  }
  if (record.admissionToolSurfaceVersion !== liveToolSurfaceVersion) {
    return {
      ok: false,
      code: "mixed_tool_surface_evidence",
      detail: `Qualification ${record.qualificationId} tool surface drifted (${record.admissionToolSurfaceVersion} -> ${liveToolSurfaceVersion}).`,
    };
  }
  if (!commit) {
    return {
      ok: false,
      code: "settlement_provenance_mismatch",
      detail: `Protocol ${protocol} settled without an immutable delivery_settlement_commits provenance record.`,
    };
  }
  if (!commit.connectorIdentity) {
    return {
      ok: false,
      code: "settlement_provenance_mismatch",
      detail: `Protocol ${protocol} settled without persisted observed connectorIdentity provenance.`,
    };
  }
  if (record.provider && commit.provider && commit.provider.toLowerCase() !== record.provider.toLowerCase()) {
    return {
      ok: false,
      code: "mixed_provider_evidence",
      detail: `Observed settlement provider "${commit.provider}" does not match admitted provider "${record.provider}".`,
    };
  }
  if (record.settlementMode && commit.settlementMode && commit.settlementMode !== record.settlementMode) {
    return {
      ok: false,
      code: "settlement_provenance_mismatch",
      detail: `Observed settlement mode "${commit.settlementMode}" does not match admitted settlement mode "${record.settlementMode}".`,
    };
  }

  // Persisted admission expectations are strictly authoritative (Q-007).
  const expectedPrincipal = record.expectedReturnPathPrincipalId ?? callerExpectations?.returnPathPrincipalId;
  if (expectedPrincipal && commit.principalId !== expectedPrincipal) {
    return {
      ok: false,
      code: "settlement_provenance_mismatch",
      detail: `Observed settlement principal "${commit.principalId}" does not match expected "${expectedPrincipal}".`,
    };
  }
  const expectedConnector = record.expectedConnectorIdentity ?? callerExpectations?.connectorIdentity;
  if (expectedConnector && commit.connectorIdentity !== expectedConnector) {
    return {
      ok: false,
      code: "settlement_provenance_mismatch",
      detail: `Observed settlement connector "${commit.connectorIdentity}" does not match expected "${expectedConnector}".`,
    };
  }
  return { ok: true };
}
