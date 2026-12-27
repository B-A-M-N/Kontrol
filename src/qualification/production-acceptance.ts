/**
 * Authenticated operator production acceptance authority (K-154-010).
 *
 * Revalidates exact running runtime/artifact identity, schema contract,
 * authentic candidate-bound test and Hermes preflight evidence, all required
 * operational qualification receipts, browser/provider identity, deployment
 * admission/rollback eligibility, and qualification-window state before
 * persisting signed production acceptance and transitioning the window.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ServerConfig } from "../config.js";
import type { DatabaseHandle } from "../db/client.js";
import { LATEST_SCHEMA_VERSION } from "../db/migrations.js";
import { resolveActiveGeneration } from "../deployment/active-generation.js";
import {
  readEffectiveHermesProviderConfigFingerprint,
  readQualificationWindowState,
  transitionQualificationWindowOnAcceptance,
} from "../deployment/qualification-window.js";
import { readEvidenceEnvelope, verifyEvidence } from "../evidence-envelope.js";
import {
  candidateTestReportEvidencePath,
  providerPreflightEvidencePath,
  readDeploymentAdmissionEvidence,
  writeProductionAcceptanceEvidence,
} from "../release-evidence.js";
import { verifyArtifactContent } from "../release-integrity.js";
import {
  projectReleaseState,
  type ProductionAcceptanceEvidence,
  type ProviderPreflightEvidence,
  type TestReportEvidence,
} from "../release-states.js";
import { readBuildIdentity } from "../runtime-identity.js";
import { RuntimeQualificationReceiptStore } from "./runtime-receipts.js";
import {
  projectLiveOperationalQualification,
  type LiveOperationalQualificationProjection,
  type LiveQualificationQueryOptions,
} from "./live-projection.js";

export interface ProductionAcceptanceInput {
  db: DatabaseHandle;
  stateDir: string;
  serverConfig?: ServerConfig;
  buildMetaPath?: string;
  artifactPath?: string;
  buildIdOverride?: string;
  contentSha256Override?: string;
  workspaceAppBuildIdOverride?: string;
  toolSurfaceVersionOverride?: string;
  operatorPrincipalId: string;
  confirmationId: string;
  deploymentId?: string;
  query?: LiveQualificationQueryOptions;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export type ProductionAcceptanceResult =
  | {
      ok: true;
      executionId: string;
      acceptance: ProductionAcceptanceEvidence;
      windowTransitioned: boolean;
      projection: LiveOperationalQualificationProjection;
    }
  | {
      ok: false;
      blockers: string[];
      projection?: LiveOperationalQualificationProjection;
    };

export function acceptProductionRelease(input: ProductionAcceptanceInput): ProductionAcceptanceResult {
  const blockers: string[] = [];
  const confirmationId = input.confirmationId?.trim() ?? "";
  if (!input.operatorPrincipalId?.trim()) {
    blockers.push("authenticated operator principal is required for production acceptance");
  }
  if (!/^[A-Za-z0-9._:/-]{4,128}$/.test(confirmationId)) {
    blockers.push("valid operator confirmationId is required for production acceptance");
  }
  if (blockers.length > 0) return { ok: false, blockers };

  const active = resolveActiveGeneration({ stateDir: input.stateDir, env: input.env });
  const artifactPath = input.artifactPath
    ?? active?.artifactPath
    ?? (input.buildMetaPath ? dirname(input.buildMetaPath) : undefined);

  const initialProjection = projectLiveOperationalQualification({
    db: input.db,
    serverConfig: input.serverConfig,
    buildMetaPath: input.buildMetaPath ?? (artifactPath ? join(artifactPath, "build-meta.json") : undefined),
    buildIdOverride: input.buildIdOverride,
    contentSha256Override: input.contentSha256Override,
    workspaceAppBuildIdOverride: input.workspaceAppBuildIdOverride,
    toolSurfaceVersionOverride: input.toolSurfaceVersionOverride,
    query: input.query,
  });

  const buildId = initialProjection.buildId;
  const contentSha256 = initialProjection.contentSha256 ?? "";
  if (!buildId || buildId === "unknown") {
    blockers.push("running server does not report an immutable buildId");
  }
  if (!contentSha256 || !/^[a-f0-9]{16,64}$/.test(contentSha256)) {
    blockers.push("running server does not report an immutable contentSha256");
  }

  // 1. Artifact content & build provenance verification
  let buildMeta: ReturnType<typeof readBuildIdentity> = {};
  if (!artifactPath || !existsSync(join(artifactPath, "build-meta.json"))) {
    blockers.push("running candidate artifact path could not be resolved for integrity verification");
  } else {
    buildMeta = readBuildIdentity(join(artifactPath, "build-meta.json"));
    const verified = verifyArtifactContent(artifactPath);
    if (!verified.ok) {
      blockers.push(`artifact content verification failed: ${verified.reason ?? "unknown reason"}`);
    }
    if (verified.buildId && verified.buildId !== buildId) {
      blockers.push(`artifact buildId (${verified.buildId}) does not match live buildId (${buildId})`);
    }
    if (verified.contentSha256 && verified.contentSha256 !== contentSha256) {
      blockers.push("artifact contentSha256 does not match live contentSha256");
    }
    if (buildMeta.gitDirty !== 0) {
      blockers.push(`candidate build provenance requires gitDirty=0 (got ${String(buildMeta.gitDirty)})`);
    }
    if (!buildMeta.gitSha) {
      blockers.push("candidate build provenance has no gitSha");
    }
    if (buildMeta.schemaVersion !== LATEST_SCHEMA_VERSION) {
      blockers.push(`candidate schema ${String(buildMeta.schemaVersion)} does not match canonical schema ${LATEST_SCHEMA_VERSION}`);
    }
  }

  // 2. Schema contract integrity
  if (!initialProjection.schemaContractOk) {
    blockers.push(`live database schema contract failed: ${initialProjection.schemaContractDetail ?? "unknown"}`);
  }

  // 3. Required operational qualification receipts
  if (!initialProjection.qualified) {
    const missing = initialProjection.items
      .filter((item) => item.required && item.state !== "qualified")
      .map((item) => `${item.kind}:${item.state}`);
    blockers.push(`operational qualification is incomplete (${missing.join(", ") || "unqualified"})`);
  }

  // 4. Browser health integrity check (K-REV-072: legacy webui_supervised profile only)
  if (initialProjection.deploymentProfile === "webui_supervised") {
    const browserHealth = initialProjection.browserHealth;
    if (browserHealth && browserHealth.integrityOk === false) {
      blockers.push("browser health reports an integrity failure");
    }
  }

  // 5. Authentic candidate-bound test report & Hermes provider preflight evidence
  const testEnvelope = readEvidenceEnvelope<TestReportEvidence>(
    candidateTestReportEvidencePath(input.stateDir, buildId),
  );
  const testPayload = testEnvelope && testEnvelope.producer === "test-manifest"
    && testEnvelope.candidateBuildId === buildId && testEnvelope.contentSha256 === contentSha256
    ? verifyEvidence(input.stateDir, testEnvelope)
    : undefined;
  if (!testPayload || testPayload.status !== "passed"
    || (buildMeta.gitSha && testPayload.sourceSha !== buildMeta.gitSha)) {
    blockers.push("no authentic candidate-bound passing test report for this build");
  }

  const preflightEnvelope = readEvidenceEnvelope<ProviderPreflightEvidence>(
    providerPreflightEvidencePath(input.stateDir, buildId),
  );
  const preflightPayload = preflightEnvelope && preflightEnvelope.producer === "hermes-provider-preflight"
    && preflightEnvelope.candidateBuildId === buildId && preflightEnvelope.contentSha256 === contentSha256
    ? verifyEvidence(input.stateDir, preflightEnvelope)
    : undefined;
  if (!preflightPayload || preflightPayload.outcome !== "passed" || preflightPayload.adapter !== "hermes-agent") {
    blockers.push("no authentic candidate-bound passing Hermes provider preflight for this build");
  }

  // Recompute projection with providerConfigFingerprint and effective live
  // provider fingerprint so provider readiness is reported alongside acceptance.
  const projection = projectLiveOperationalQualification({
    db: input.db,
    serverConfig: input.serverConfig,
    buildMetaPath: input.buildMetaPath ?? (artifactPath ? join(artifactPath, "build-meta.json") : undefined),
    buildIdOverride: input.buildIdOverride,
    contentSha256Override: input.contentSha256Override,
    workspaceAppBuildIdOverride: input.workspaceAppBuildIdOverride,
    toolSurfaceVersionOverride: input.toolSurfaceVersionOverride,
    providerConfigFingerprint: preflightPayload?.providerConfigFingerprint,
    effectiveProviderConfigFingerprint: readEffectiveHermesProviderConfigFingerprint(input.env ?? process.env),
    query: input.query,
  });

  // 6. Deployment admission or rollback eligibility
  const admissionEnvelope = readDeploymentAdmissionEvidence(input.stateDir, buildId, contentSha256);
  const hasAdmission = Boolean(admissionEnvelope?.payload?.rollbackCapsuleValidated === true);
  if (!hasAdmission && artifactPath) {
    const releaseReport = projectReleaseState({
      artifactPath,
      stateDir: input.stateDir,
      env: input.env,
      evidence: {
        ...(testEnvelope ? { testReport: testEnvelope } : {}),
        ...(preflightEnvelope ? { inference: preflightEnvelope } : {}),
      },
    });
    if (!releaseReport.gates.deploymentEligible.ok) {
      blockers.push(
        `candidate lacks deployment admission or valid rollback eligibility: ${releaseReport.gates.deploymentEligible.blockers.join("; ")}`,
      );
    }
  } else if (!hasAdmission) {
    blockers.push("no authentic deployment admission evidence for this build");
  }

  // 7. Qualification window state
  const windowState = readQualificationWindowState(input.stateDir);
  let effectiveDeploymentId = input.deploymentId ?? admissionEnvelope?.payload?.deploymentId;
  const now = input.now ?? new Date();
  if (windowState.status === "invalid") {
    blockers.push(`qualification window is invalid (fail-closed): ${windowState.reason}`);
  } else if (windowState.status === "valid" && windowState.record.status === "active") {
    const win = windowState.record;
    if (win.candidateBuildId !== buildId || win.candidateContentSha256 !== contentSha256) {
      blockers.push(`active qualification window is bound to ${win.candidateBuildId}/${win.candidateContentSha256}, not ${buildId}/${contentSha256}`);
    }
    if (now.getTime() >= Date.parse(win.expiresAt)) {
      blockers.push(`qualification window expired at ${win.expiresAt}; rollback or operator recovery required`);
    }
    if (input.deploymentId && win.deploymentId !== input.deploymentId) {
      blockers.push(`deploymentId (${input.deploymentId}) does not match active qualification window (${win.deploymentId})`);
    }
    const passedSet = new Set(
      projection.items.filter((item) => item.state === "qualified").map((item) => item.kind),
    );
    const windowMissing = win.requiredQualificationKinds.filter((kind) => !passedSet.has(kind));
    if (windowMissing.length > 0) {
      blockers.push(`qualification window required kinds not yet passed: ${windowMissing.join(", ")}`);
    }
    // K-WAKE-R12-003: For external_reviewer_round_trip required by an active
    // deployment window, verify that a passing operational receipt is explicitly
    // bound to THIS active deploymentId, candidateContentSha256, deployment_qualification
    // mode, and window interval (never reusing a receipt from an earlier deployment)!
    if (win.requiredQualificationKinds.includes("external_reviewer_round_trip")) {
      const extItem = projection.items.find((item) => item.kind === "external_reviewer_round_trip");
      const extSubjectFp = extItem?.expectedSubjectFingerprint ?? "";
      const receiptStore = new RuntimeQualificationReceiptStore(input.db.db);
      const deploymentBoundReceipt = extSubjectFp
        ? receiptStore.current({
            kind: "external_reviewer_round_trip",
            buildId,
            subjectFingerprint: extSubjectFp,
            toolSurfaceVersion: projection.toolSurfaceVersion,
            at: now.toISOString(),
            acceptanceContext: {
              deploymentId: win.deploymentId,
              candidateContentSha256: win.candidateContentSha256,
              openedAt: win.openedAt,
              expiresAt: win.expiresAt,
            },
          })
        : undefined;
      if (!deploymentBoundReceipt) {
        blockers.push(
          `external_reviewer_round_trip receipt is not bound to active deployment window ${win.deploymentId} (${win.candidateContentSha256})`,
        );
      }
    }
    effectiveDeploymentId = win.deploymentId;
  }

  if (blockers.length > 0) {
    return { ok: false, blockers, projection };
  }

  const nowIso = now.toISOString();
  const browserAuthRevision = typeof projection.webuiSubject?.browserAuthRevision === "string"
    ? projection.webuiSubject.browserAuthRevision
    : undefined;
  const executionId = `accept-${createHash("sha256").update(`${buildId}:${contentSha256}:${confirmationId}:${projection.runtimeConfigFingerprint}`).digest("hex").slice(0, 16)}`;

  const acceptance: ProductionAcceptanceEvidence = {
    candidateBuildId: buildId,
    contentSha256,
    decision: "accepted",
    operatorAuthenticated: true,
    operatorPrincipalId: input.operatorPrincipalId.trim(),
    confirmationId,
    ...(effectiveDeploymentId ? { deploymentId: effectiveDeploymentId } : {}),
    runtimeConfigFingerprint: projection.runtimeConfigFingerprint,
    ...(preflightPayload?.providerConfigFingerprint ? { providerConfigFingerprint: preflightPayload.providerConfigFingerprint } : {}),
    ...(browserAuthRevision ? { browserAuthRevision } : {}),
    toolSurfaceVersion: projection.toolSurfaceVersion,
    observedAt: nowIso,
  };

  writeProductionAcceptanceEvidence({
    stateDir: input.stateDir,
    buildId,
    contentSha256,
    executionId,
    evidence: acceptance,
  });

  const windowResult = transitionQualificationWindowOnAcceptance({
    stateDir: input.stateDir,
    candidateBuildId: buildId,
    candidateContentSha256: contentSha256,
    deploymentId: effectiveDeploymentId,
    acceptanceExecutionId: executionId,
    runtimeConfigFingerprint: projection.runtimeConfigFingerprint,
    now,
  });

  return {
    ok: true,
    executionId,
    acceptance,
    windowTransitioned: windowResult.transitioned,
    projection,
  };
}
