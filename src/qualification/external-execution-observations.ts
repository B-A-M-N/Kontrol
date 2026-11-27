/**
 * Authoritative External Execution Observation Admission & Qualification Window
 * Verification Authority (K-WAKE-R10-001..004).
 *
 * Extracted from `external-reviewer-evidence.ts` so observation admission and
 * two-round causal workflow verification have clean, separate ownership boundaries.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import { externalExecutionObservations } from "../db/schema.js";
import { readQualificationWindowState } from "../deployment/qualification-window.js";

export class QualificationEvidenceError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "QualificationEvidenceError";
    this.code = code;
  }
}

export type ExternalExecutionEvidenceStage =
  | "dispatch_accepted"
  | "external_execution_identified"
  | "external_execution_observed"
  | "external_execution_verified"
  | "canonical_settlement_observed";

export type ExternalExecutionObservationKind =
  | "provider_attested"
  | "operator_controlled";

export interface ExternalExecutionObservation {
  id: string;
  qualificationWindowId: string;
  buildId: string;
  deploymentId?: string;
  candidateContentSha256?: string;
  enrollmentId: string;
  enrollmentGeneration: number;
  invocationId: string;
  claimGeneration: number;
  authenticatedPrincipalId?: string;
  connectorIdentity?: string;
  authenticatedObserverId: string;
  observedExecutionStartedAt: string;
  observedInvocationClaimedAt: string;
  observationKind: ExternalExecutionObservationKind;
  evidenceStage: ExternalExecutionEvidenceStage;
  externalExecutionId?: string;
  supportingEvidenceRef?: string;
  notes?: string;
  createdAt: string;
}

export interface SqliteQueryLike {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all?(...params: unknown[]): unknown[];
  };
  transaction?<T>(fn: () => T): () => T;
}

export interface ResolvedExternalQualificationWindow {
  qualificationWindowId: string;
  buildId: string;
  deploymentId?: string;
  candidateContentSha256?: string;
  openedAt: string;
  expiresAt?: string;
}

/**
 * K-WAKE-R10-002: Fail-closed qualification window validation binding BOTH
 * deployment qualification-window authority (`qualification-window.json`) AND
 * persisted `qualification_runs` execution records. Nonexistent, expired,
 * cancelled, or mismatched windows are ALWAYS rejected (zero silent catch).
 */
export function resolveActiveExternalQualificationWindow(
  sqlite: SqliteQueryLike,
  input: {
    qualificationWindowId: string;
    stateDir?: string;
    expectedBuildId?: string;
    expectedCandidateContentSha256?: string;
    now?: Date;
    allowAcceptedDeploymentWindow?: boolean;
  },
): { ok: true; window: ResolvedExternalQualificationWindow } | { ok: false; code: string; reason: string } {
  const windowId = input.qualificationWindowId.trim();
  if (!windowId) {
    return {
      ok: false,
      code: "qualification_window_missing",
      reason: "qualificationWindowId is required.",
    };
  }
  const nowMs = (input.now ?? new Date()).getTime();

  // 1. Check deployment qualification-window authority when stateDir is available.
  let depWin: {
    deploymentId: string;
    candidateBuildId: string;
    candidateContentSha256: string;
    openedAt: string;
    expiresAt: string;
    status: string;
  } | undefined;

  if (input.stateDir) {
    const readRes = readQualificationWindowState(input.stateDir);
    if (readRes.status === "invalid") {
      return {
        ok: false,
        code: "qualification_window_invalid",
        reason: `Deployment qualification window is invalid: ${readRes.reason}`,
      };
    }
    if (readRes.status === "valid") {
      const rec = readRes.record;
      const statusAllowed = rec.status === "active" || (input.allowAcceptedDeploymentWindow && rec.status === "accepted");
      if (!statusAllowed) {
        return {
          ok: false,
          code: "qualification_window_inactive",
          reason: `Deployment qualification window "${rec.deploymentId}" is in status "${rec.status}".`,
        };
      }
      if (!rec.authorization?.operatorConfirmed) {
        return {
          ok: false,
          code: "qualification_window_unauthorized",
          reason: `Deployment qualification window "${rec.deploymentId}" lacks operator confirmation.`,
        };
      }
      if (rec.status === "active" && Date.parse(rec.expiresAt) <= nowMs) {
        return {
          ok: false,
          code: "qualification_window_expired",
          reason: `Deployment qualification window "${rec.deploymentId}" expired at ${rec.expiresAt}.`,
        };
      }
      if (!rec.requiredQualificationKinds.includes("external_reviewer_round_trip")) {
        return {
          ok: false,
          code: "qualification_window_scope_forbidden",
          reason: `Deployment qualification window "${rec.deploymentId}" does not include external_reviewer_round_trip in scope.`,
        };
      }
      if (input.expectedBuildId && rec.candidateBuildId !== input.expectedBuildId) {
        return {
          ok: false,
          code: "qualification_window_build_mismatch",
          reason: `Deployment qualification window candidateBuildId "${rec.candidateBuildId}" does not match "${input.expectedBuildId}".`,
        };
      }
      if (input.expectedCandidateContentSha256 && rec.candidateContentSha256 !== input.expectedCandidateContentSha256) {
        return {
          ok: false,
          code: "qualification_window_content_mismatch",
          reason: `Deployment qualification window candidateContentSha256 does not match expected candidate digest.`,
        };
      }
      depWin = {
        deploymentId: rec.deploymentId,
        candidateBuildId: rec.candidateBuildId,
        candidateContentSha256: rec.candidateContentSha256,
        openedAt: rec.openedAt,
        expiresAt: rec.expiresAt,
        status: rec.status,
      };
    }
  }

  // 2. Check persisted `qualification_runs` execution record in SQLite (no silent catch!).
  const runRow = sqlite.prepare(`
    select qualification_id as id,
           admission_build_id as buildId,
           execution_status as status,
           created_at as createdAt
      from qualification_runs
     where qualification_id = ?
     limit 1
  `).get(windowId) as {
    id?: string;
    buildId?: string;
    status?: string;
    createdAt?: string;
  } | undefined;

  if (runRow?.id) {
    if (runRow.status === "cancelled" || runRow.status === "failed") {
      return {
        ok: false,
        code: "qualification_window_inactive",
        reason: `Qualification execution "${windowId}" is in terminal status "${runRow.status}".`,
      };
    }
    if (input.expectedBuildId && runRow.buildId !== input.expectedBuildId) {
      return {
        ok: false,
        code: "qualification_window_build_mismatch",
        reason: `Qualification execution "${windowId}" build "${runRow.buildId}" does not match "${input.expectedBuildId}".`,
      };
    }
    if (depWin && depWin.candidateBuildId !== runRow.buildId) {
      return {
        ok: false,
        code: "qualification_window_build_mismatch",
        reason: `Qualification execution "${windowId}" build "${runRow.buildId}" disagrees with deployment window build "${depWin.candidateBuildId}".`,
      };
    }
    return {
      ok: true,
      window: {
        qualificationWindowId: runRow.id,
        buildId: runRow.buildId!,
        ...(depWin ? {
          deploymentId: depWin.deploymentId,
          candidateContentSha256: depWin.candidateContentSha256,
          expiresAt: depWin.expiresAt,
        } : {}),
        openedAt: depWin?.openedAt ?? runRow.createdAt ?? new Date(0).toISOString(),
      },
    };
  }

  // 3. If no qualification_runs row exists, accept ONLY if windowId matches the
  //    active authorized deployment qualification window's deploymentId!
  if (depWin && depWin.deploymentId === windowId) {
    return {
      ok: true,
      window: {
        qualificationWindowId: depWin.deploymentId,
        buildId: depWin.candidateBuildId,
        deploymentId: depWin.deploymentId,
        candidateContentSha256: depWin.candidateContentSha256,
        openedAt: depWin.openedAt,
        expiresAt: depWin.expiresAt,
      },
    };
  }

  return {
    ok: false,
    code: "qualification_window_not_found",
    reason: `Authoritative active qualification window "${windowId}" was not found.`,
  };
}

export interface RecordOperatorObservationInput {
  qualificationWindowId: string;
  invocationId: string;
  authenticatedObserverId: string;
  observedExecutionStartedAt: string;
  observedInvocationClaimedAt: string;
  stateDir?: string;
  expectedBuildId?: string;
  expectedCandidateContentSha256?: string;
  externalExecutionId?: string;
  supportingEvidenceRef?: string;
  notes?: string;
  now?: Date;
}

/**
 * K-WAKE-R10-001..004: Server-owned authoritative store for authenticated
 * external execution observations.
 *
 * - `recordOperatorControlledObservation` derives `buildId`, `enrollmentId`,
 *   `enrollmentGeneration`, `claimGeneration`, `authenticatedPrincipalId`,
 *   `connectorIdentity`, `observationKind = "operator_controlled"`, and
 *   `evidenceStage = "external_execution_observed"` strictly from server state.
 * - `recordVerifiedProviderObservation` fails closed unless backed by an
 *   implemented cryptographic provider attestation authority (never an
 *   arbitrary caller-supplied enum).
 */
export class ExternalExecutionObservationStore {
  constructor(private readonly db: DatabaseHandle) {}

  recordOperatorControlledObservation(input: RecordOperatorObservationInput): ExternalExecutionObservation {
    const windowId = input.qualificationWindowId.trim();
    const invocationId = input.invocationId.trim();
    const observerId = input.authenticatedObserverId.trim();
    if (!windowId || !invocationId || !observerId) {
      throw new QualificationEvidenceError(
        "observation_fields_missing",
        "Operator-controlled observation requires qualificationWindowId, invocationId, and authenticatedObserverId.",
      );
    }

    const now = input.now ?? new Date();
    const winRes = resolveActiveExternalQualificationWindow(this.db.sqlite, {
      qualificationWindowId: windowId,
      stateDir: input.stateDir,
      expectedBuildId: input.expectedBuildId,
      expectedCandidateContentSha256: input.expectedCandidateContentSha256,
      now,
    });
    if (!winRes.ok) {
      throw new QualificationEvidenceError(winRes.code, winRes.reason);
    }
    const win = winRes.window;

    const startedMs = Date.parse(input.observedExecutionStartedAt);
    const claimedMs = Date.parse(input.observedInvocationClaimedAt);
    if (!Number.isFinite(startedMs) || !Number.isFinite(claimedMs) || startedMs > claimedMs) {
      throw new QualificationEvidenceError(
        "observation_timestamps_invalid",
        "Observation requires valid ISO timestamps with observedExecutionStartedAt <= observedInvocationClaimedAt.",
      );
    }
    const winOpenedMs = Date.parse(win.openedAt);
    if (Number.isFinite(winOpenedMs) && startedMs < winOpenedMs) {
      throw new QualificationEvidenceError(
        "observation_precedes_window",
        `Observed execution start (${input.observedExecutionStartedAt}) precedes qualification window open (${win.openedAt}).`,
      );
    }
    if (win.expiresAt) {
      const winExpiresMs = Date.parse(win.expiresAt);
      if (Number.isFinite(winExpiresMs) && claimedMs > winExpiresMs) {
        throw new QualificationEvidenceError(
          "observation_after_window_expiry",
          `Observed claim (${input.observedInvocationClaimedAt}) exceeds qualification window expiry (${win.expiresAt}).`,
        );
      }
    }

    // K-WAKE-R10-003: Derive exact claimGeneration, enrollmentId, enrollmentGeneration,
    // principalId, connectorIdentity, and claim/settlement timestamps from authoritative DB!
    const inv = this.db.sqlite.prepare(`
      select id,
             state,
             claim_generation as claimGeneration,
             claimed_by_principal_id as claimedByPrincipalId,
             claimed_by_enrollment_id as claimedByEnrollmentId,
             claimed_enrollment_generation as claimedEnrollmentGeneration,
             picked_up_at as pickedUpAt,
             settled_at as settledAt
        from reviewer_invocations
       where id = ?
       limit 1
    `).get(invocationId) as {
      id?: string;
      state?: string;
      claimGeneration?: number;
      claimedByPrincipalId?: string | null;
      claimedByEnrollmentId?: string | null;
      claimedEnrollmentGeneration?: number | null;
      pickedUpAt?: string | null;
      settledAt?: string | null;
    } | undefined;
    if (
      !inv?.id
      || !inv.claimedByEnrollmentId
      || !inv.claimedEnrollmentGeneration
      || !inv.claimGeneration
      || inv.claimGeneration < 1
    ) {
      throw new QualificationEvidenceError(
        "observation_invocation_unclaimed",
        `Invocation "${invocationId}" has no active or settled external reviewer claim to observe.`,
      );
    }

    if (inv.settledAt) {
      const settledMs = Date.parse(inv.settledAt);
      if (Number.isFinite(settledMs) && claimedMs > settledMs) {
        throw new QualificationEvidenceError(
          "observation_claim_after_settlement",
          `Observed invocation claim (${input.observedInvocationClaimedAt}) is after canonical settlement (${inv.settledAt}).`,
        );
      }
    }

    const enr = this.db.sqlite.prepare(`
      select id, generation, status, reviewer_principal_id as principalId, connector_identity as connectorIdentity
        from external_reviewer_enrollments
       where id = ?
       limit 1
    `).get(inv.claimedByEnrollmentId) as {
      id?: string;
      generation?: number;
      status?: string;
      principalId?: string;
      connectorIdentity?: string;
    } | undefined;
    if (!enr?.id || enr.status !== "active" || enr.generation !== inv.claimedEnrollmentGeneration) {
      throw new QualificationEvidenceError(
        "observation_enrollment_mismatch",
        `Enrollment "${inv.claimedByEnrollmentId}" (gen=${inv.claimedEnrollmentGeneration}) is not active.`,
      );
    }

    const id = `obs_${randomUUID()}`;
    const createdAt = now.toISOString();
    const observationKind: ExternalExecutionObservationKind = "operator_controlled";
    const evidenceStage: ExternalExecutionEvidenceStage = "external_execution_observed";

    this.db.db.insert(externalExecutionObservations).values({
      id,
      qualificationWindowId: win.qualificationWindowId,
      buildId: win.buildId,
      deploymentId: win.deploymentId ?? null,
      candidateContentSha256: win.candidateContentSha256 ?? null,
      enrollmentId: enr.id,
      enrollmentGeneration: enr.generation,
      invocationId: inv.id,
      claimGeneration: inv.claimGeneration,
      authenticatedPrincipalId: inv.claimedByPrincipalId ?? enr.principalId ?? null,
      connectorIdentity: enr.connectorIdentity ?? null,
      authenticatedObserverId: observerId,
      observedExecutionStartedAt: input.observedExecutionStartedAt,
      observedInvocationClaimedAt: input.observedInvocationClaimedAt,
      observationKind,
      evidenceStage,
      externalExecutionId: input.externalExecutionId?.trim() || null,
      supportingEvidenceRef: input.supportingEvidenceRef?.trim() || null,
      notes: input.notes?.trim() || null,
      createdAt,
    }).run();

    return {
      id,
      qualificationWindowId: win.qualificationWindowId,
      buildId: win.buildId,
      ...(win.deploymentId ? { deploymentId: win.deploymentId } : {}),
      ...(win.candidateContentSha256 ? { candidateContentSha256: win.candidateContentSha256 } : {}),
      enrollmentId: enr.id,
      enrollmentGeneration: enr.generation,
      invocationId: inv.id,
      claimGeneration: inv.claimGeneration,
      ...(inv.claimedByPrincipalId || enr.principalId
        ? { authenticatedPrincipalId: inv.claimedByPrincipalId ?? enr.principalId }
        : {}),
      ...(enr.connectorIdentity ? { connectorIdentity: enr.connectorIdentity } : {}),
      authenticatedObserverId: observerId,
      observedExecutionStartedAt: input.observedExecutionStartedAt,
      observedInvocationClaimedAt: input.observedInvocationClaimedAt,
      observationKind,
      evidenceStage,
      ...(input.externalExecutionId?.trim() ? { externalExecutionId: input.externalExecutionId.trim() } : {}),
      ...(input.supportingEvidenceRef?.trim() ? { supportingEvidenceRef: input.supportingEvidenceRef.trim() } : {}),
      ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
      createdAt,
    };
  }

  /**
   * K-WAKE-R10-004: Provider-attested observation path is explicitly gated on
   * cryptographic provider verification (never assignable from an arbitrary
   * caller-supplied enumeration).
   */
  recordVerifiedProviderObservation(_input: unknown): never {
    throw new QualificationEvidenceError(
      "provider_attestation_unavailable",
      "Cryptographic provider execution attestation is not yet supported; use authenticated operator-controlled observation.",
    );
  }

  get(id: string): ExternalExecutionObservation | undefined {
    const row = this.db.sqlite.prepare(`
      select id,
             qualification_window_id as qualificationWindowId,
             build_id as buildId,
             deployment_id as deploymentId,
             candidate_content_sha256 as candidateContentSha256,
             enrollment_id as enrollmentId,
             enrollment_generation as enrollmentGeneration,
             invocation_id as invocationId,
             claim_generation as claimGeneration,
             authenticated_principal_id as authenticatedPrincipalId,
             connector_identity as connectorIdentity,
             authenticated_observer_id as authenticatedObserverId,
             observed_execution_started_at as observedExecutionStartedAt,
             observed_invocation_claimed_at as observedInvocationClaimedAt,
             observation_kind as observationKind,
             evidence_stage as evidenceStage,
             external_execution_id as externalExecutionId,
             supporting_evidence_ref as supportingEvidenceRef,
             notes,
             created_at as createdAt
        from external_execution_observations
       where id = ?
       limit 1
    `).get(id) as Record<string, unknown> | undefined;
    if (!row?.id) return undefined;
    return {
      id: String(row.id),
      qualificationWindowId: String(row.qualificationWindowId),
      buildId: String(row.buildId),
      ...(typeof row.deploymentId === "string" ? { deploymentId: row.deploymentId } : {}),
      ...(typeof row.candidateContentSha256 === "string" ? { candidateContentSha256: row.candidateContentSha256 } : {}),
      enrollmentId: String(row.enrollmentId),
      enrollmentGeneration: Number(row.enrollmentGeneration),
      invocationId: String(row.invocationId),
      claimGeneration: typeof row.claimGeneration === "number" ? row.claimGeneration : 0,
      ...(typeof row.authenticatedPrincipalId === "string" ? { authenticatedPrincipalId: row.authenticatedPrincipalId } : {}),
      ...(typeof row.connectorIdentity === "string" ? { connectorIdentity: row.connectorIdentity } : {}),
      authenticatedObserverId: String(row.authenticatedObserverId),
      observedExecutionStartedAt: String(row.observedExecutionStartedAt),
      observedInvocationClaimedAt: String(row.observedInvocationClaimedAt),
      observationKind: String(row.observationKind) as ExternalExecutionObservationKind,
      evidenceStage: String(row.evidenceStage) as ExternalExecutionEvidenceStage,
      ...(typeof row.externalExecutionId === "string" ? { externalExecutionId: row.externalExecutionId } : {}),
      ...(typeof row.supportingEvidenceRef === "string" ? { supportingEvidenceRef: row.supportingEvidenceRef } : {}),
      ...(typeof row.notes === "string" ? { notes: row.notes } : {}),
      createdAt: String(row.createdAt),
    };
  }
}
