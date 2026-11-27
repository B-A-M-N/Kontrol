/**
 * Live `kontrol qualify external-reviewer` workflow (K-WAKE-R12-004).
 *
 * Drives the canonical two-round `external_reviewer_round_trip` qualification
 * lifecycle through existing Kontrol authorities without browser automation:
 *   1. Resolve active operator-confirmed deployment qualification window.
 *   2. Resolve authoritative runtime identity (`buildId`, `toolSurfaceVersion`, `candidateContentSha256`).
 *   3. Resolve exact external reviewer enrollment and compatible real ACP worker.
 *   4. Dispatch a bounded qualification task under `qualificationKind: "external_reviewer_round_trip"`.
 *   5. Observe Round 1 submission -> independently initiated external review (`changes_requested`)
 *      -> worker continuation consumption -> Round 2 corrected submission -> independently
 *      initiated external review (`approve`).
 *   6. Collect authenticated observation receipt IDs (from `--obs1`/`--obs2` or via
 *      `record_external_execution_observation`) and admit the exact-generation receipt
 *      through `importQualificationReceipt(..., { strict: true })`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../../../db/client.js";
import { resolveActiveGeneration } from "../../../deployment/active-generation.js";
import { readQualificationWindowState } from "../../../deployment/qualification-window.js";
import { readBuildIdentity } from "../../../runtime-identity.js";
import { ExternalReviewerEnrollmentStore } from "../../../reviewer-invocation/enrollment-store.js";
import { ReviewerInvocationStore } from "../../../reviewer-invocation/invocation-store.js";
import { resolveExternalReviewerQualificationSubject } from "../../../qualification/runtime-qualification.js";
import { QualificationProgressReporter } from "../../qualification-progress.js";
import {
  connectReviewerMcp,
  createBudgetedMcpCaller,
  fetchLiveServerIdentity,
  flagValue,
  sleep,
} from "../context.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy } from "../deadline-policy.js";
import { prepareQualificationWorkspace } from "../fixture-workspace.js";
import { importQualificationReceipt } from "../receipt-import.js";

export interface ExternalReviewerQualificationPreflight {
  ok: boolean;
  blockers: string[];
  stateDir: string;
  deploymentId?: string;
  candidateBuildId?: string;
  candidateContentSha256?: string;
  enrollmentId?: string;
  enrollmentGeneration?: number;
  transport?: string;
}

/**
 * Pure preflight validator for `kontrol qualify external-reviewer` so callers
 * and tests can verify active deployment window, packaged release identity, and
 * active external reviewer enrollment before dispatching any worker.
 */
export function preflightExternalReviewerQualification(input: {
  stateDir: string;
  enrollmentId: string;
  artifactPath?: string;
  now?: Date;
}): ExternalReviewerQualificationPreflight {
  const blockers: string[] = [];
  const now = input.now ?? new Date();
  const winState = readQualificationWindowState(input.stateDir);
  let deploymentId: string | undefined;
  let candidateBuildId: string | undefined;
  let candidateContentSha256: string | undefined;

  if (winState.status === "none") {
    blockers.push("No active deployment qualification window (qualification-window.json) found.");
  } else if (winState.status === "invalid") {
    blockers.push(`Deployment qualification window is invalid: ${winState.reason}`);
  } else {
    const rec = winState.record;
    if (rec.status !== "active") {
      blockers.push(`Deployment qualification window "${rec.deploymentId}" is in status "${rec.status}", expected "active".`);
    }
    if (!rec.authorization?.operatorConfirmed) {
      blockers.push(`Deployment qualification window "${rec.deploymentId}" lacks operator confirmation.`);
    }
    if (Date.parse(rec.expiresAt) <= now.getTime()) {
      blockers.push(`Deployment qualification window "${rec.deploymentId}" expired at ${rec.expiresAt}.`);
    }
    if (!rec.requiredQualificationKinds.includes("external_reviewer_round_trip")) {
      blockers.push(`Deployment qualification window "${rec.deploymentId}" does not include external_reviewer_round_trip.`);
    }
    deploymentId = rec.deploymentId;
    candidateBuildId = rec.candidateBuildId;
    candidateContentSha256 = rec.candidateContentSha256;
  }

  const active = resolveActiveGeneration({ stateDir: input.stateDir });
  const artifactPath = input.artifactPath ?? active?.artifactPath;
  const buildMeta = artifactPath ? readBuildIdentity(join(artifactPath, "build-meta.json")) : undefined;
  if (!buildMeta?.buildId || !buildMeta?.contentSha256) {
    blockers.push("Active candidate artifact build-meta.json with buildId and contentSha256 is required.");
  } else {
    if (candidateBuildId && buildMeta.buildId !== candidateBuildId) {
      blockers.push(`Active buildId "${buildMeta.buildId}" does not match qualification window candidateBuildId "${candidateBuildId}".`);
    }
    if (candidateContentSha256 && buildMeta.contentSha256 !== candidateContentSha256) {
      blockers.push("Active artifact contentSha256 does not match qualification window candidateContentSha256.");
    }
  }

  let enrollmentGeneration: number | undefined;
  let transport: string | undefined;
  const db = openDatabase(input.stateDir);
  try {
    const enrollments = new ExternalReviewerEnrollmentStore(db);
    const enr = enrollments.get(input.enrollmentId);
    if (!enr) {
      blockers.push(`External reviewer enrollment "${input.enrollmentId}" was not found.`);
    } else if (enr.status !== "active") {
      blockers.push(`External reviewer enrollment "${input.enrollmentId}" is "${enr.status}", expected "active".`);
    } else {
      enrollmentGeneration = enr.generation;
      transport = enr.transport;
    }
  } finally {
    db.close();
  }

  return {
    ok: blockers.length === 0,
    blockers,
    stateDir: input.stateDir,
    deploymentId,
    candidateBuildId,
    candidateContentSha256,
    enrollmentId: input.enrollmentId,
    enrollmentGeneration,
    transport,
  };
}

export async function runQualifyExternalReviewer(args: string[]): Promise<Record<string, unknown>> {
  const enrollmentId = flagValue(args, "--enrollment-id")?.trim();
  if (!enrollmentId) {
    throw new Error("kontrol qualify external-reviewer requires --enrollment-id <id>");
  }
  const agentName = flagValue(args, "--agent")?.trim() ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT ?? "hermes-agent";
  const providedObs1 = flagValue(args, "--obs1")?.trim();
  const providedObs2 = flagValue(args, "--obs2")?.trim();
  const progress = new QualificationProgressReporter({ json: args.includes("--json") });
  const deadlinePolicy = resolveQualificationDeadlinePolicy(args);
  const budget = createQualificationRunBudget(deadlinePolicy);
  const callBudgeted = createBudgetedMcpCaller(budget);
  const { client, config } = await connectReviewerMcp(budget);

  try {
    progress.emit("core_readiness", "started", `Validating active deployment window and enrollment ${enrollmentId}`);
    const preflight = preflightExternalReviewerQualification({
      stateDir: config.stateDir,
      enrollmentId,
    });
    if (!preflight.ok) {
      throw new Error(`External reviewer qualification preflight failed:\n  - ${preflight.blockers.join("\n  - ")}`);
    }
    const live = await fetchLiveServerIdentity(client, budget);
    const ws = prepareQualificationWorkspace(args, "external-reviewer");
    const openRes = await callBudgeted(client, "open_workspace", {
      path: ws.workspacePath,
      mode: "checkout",
    }, { phase: "admission" });
    const workspaceId = String(openRes.workspaceId ?? "");
    if (!workspaceId) throw new Error("open_workspace did not return a workspaceId");

    progress.emit("worker_execution", "started", `Dispatching ${agentName} for external_reviewer_round_trip`);
    const dispatchRes = await callBudgeted(client, "submit_to_coding_agent", {
      workspaceId,
      agentName,
      qualificationKind: "external_reviewer_round_trip",
      task: "Create or update qualification-marker.txt with version=1, submit for external review, wait for changes_requested feedback, update to version=2, and resubmit for final approval.",
    }, { phase: "execution" });
    const workSessionId = String(dispatchRes.workSessionId ?? "");
    if (!workSessionId) throw new Error("submit_to_coding_agent did not return workSessionId");

    await callBudgeted(client, "configure_review_route", {
      workSessionId,
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: preflight.transport,
      enrollmentId,
    }, { phase: "admission" });

    progress.emit("settlement", "started", `Waiting for two independently initiated external reviewer rounds on ${workSessionId}`);
    const deadlineMs = Date.now() + deadlinePolicy.reviewMs;
    const db = openDatabase(config.stateDir);
    try {
      const invStore = new ReviewerInvocationStore(db);
      let settled: ReturnType<ReviewerInvocationStore["listByWorkSession"]> = [];
      while (Date.now() < deadlineMs) {
        settled = invStore
          .listByWorkSession(workSessionId)
          .filter((i) => i.state === "settled" && i.submissionId)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        if (settled.length >= 2) break;
        await sleep(2000);
      }
      if (settled.length < 2) {
        throw new Error(
          `Timed out waiting for two independently settled external reviewer rounds on work session ${workSessionId} (observed ${settled.length}).`,
        );
      }
      const inv1 = settled[0]!;
      const inv2 = settled[1]!;

      const obs1Id = providedObs1 ?? String(
        (await callBudgeted(client, "record_external_execution_observation", {
          qualificationWindowId: preflight.deploymentId!,
          invocationId: inv1.id,
          observedExecutionStartedAt: inv1.pickedUpAt ?? inv1.createdAt,
          supportingEvidenceRef: `cli-external-reviewer:${workSessionId}:round1`,
        }, { phase: "review" })).observationId ?? "",
      );
      const obs2Id = providedObs2 ?? String(
        (await callBudgeted(client, "record_external_execution_observation", {
          qualificationWindowId: preflight.deploymentId!,
          invocationId: inv2.id,
          observedExecutionStartedAt: inv2.pickedUpAt ?? inv2.createdAt,
          supportingEvidenceRef: `cli-external-reviewer:${workSessionId}:round2`,
        }, { phase: "review" })).observationId ?? "",
      );

      const loadSubProvenance = (subId: string) => {
        const row = db.sqlite.prepare(`
          select s.id as submissionId,
                 s.producer_run_id as runId,
                 s.producer_attempt_number as attemptNumber,
                 s.producer_agent_id as agentId,
                 s.producer_execution_identity_sha256 as executionIdentitySha256,
                 a.execution_identity_source as identitySource
            from work_session_submissions s
            left join acp_run_dispatch_attempts a
              on a.run_id = s.producer_run_id and a.attempt_number = s.producer_attempt_number
           where s.id = ?
           limit 1
        `).get(subId) as Record<string, unknown> | undefined;
        if (!row) throw new Error(`Missing canonical submission provenance for ${subId}`);
        return row;
      };

      const subj = resolveExternalReviewerQualificationSubject(db.sqlite, {
        buildId: live.buildId,
        toolSurfaceVersion: live.toolSurfaceVersion,
        enrollmentId,
        stateDir: config.stateDir,
        protocol: inv1.protocol,
      });
      if (!subj.ok) {
        throw new Error(`Unable to resolve canonical external qualification subject: ${subj.code} (${subj.missingFields.join(", ")})`);
      }

      const receiptPayload = {
        kind: "external_reviewer_round_trip",
        buildId: live.buildId,
        serverVersion: live.serverVersion,
        toolSurfaceVersion: live.toolSurfaceVersion,
        subjectFingerprint: subj.fingerprint,
        status: "passed",
        workSessionId,
        routeId: inv1.routeId,
        evidence: {
          enrollmentId,
          enrollmentGeneration: preflight.enrollmentGeneration,
          transport: preflight.transport,
          firstInvocationId: inv1.id,
          firstSubmissionId: inv1.submissionId,
          firstSettlementReceiptId: inv1.id,
          secondInvocationId: inv2.id,
          secondSubmissionId: inv2.submissionId,
          secondSettlementReceiptId: inv2.id,
          workerExecutionIdentities: [
            loadSubProvenance(inv1.submissionId!),
            loadSubProvenance(inv2.submissionId!),
          ],
          browserAutomationUsed: false,
          executionOriginEvidence: {
            observationReceiptIds: [obs1Id, obs2Id],
          },
        },
      };

      const receiptDir = join(config.stateDir, "qualification-receipts");
      mkdirSync(receiptDir, { recursive: true });
      const receiptPath = join(receiptDir, `external-reviewer-${workSessionId}.json`);
      writeFileSync(receiptPath, `${JSON.stringify(receiptPayload, null, 2)}\n`, "utf8");
      const imported = importQualificationReceipt(receiptPath, { strict: true });
      progress.emit("terminal_verification", "ok", `Admitted external_reviewer_round_trip receipt ${String(imported.id)}`);
      return {
        ok: true,
        workSessionId,
        deploymentId: preflight.deploymentId,
        receiptPath,
        receipt: imported,
      };
    } finally {
      db.close();
    }
  } finally {
    await client.close();
  }
}
