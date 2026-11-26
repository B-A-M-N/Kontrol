/**
 * Bounded qualification fixture permission handling and submission waiting
 * (Section 6). Only approvals that strictly match `FixturePermissionContract`
 * are auto-approved and tagged `qualification_fixture_auto_approval`.
 */
import type { Client } from "@modelcontextprotocol/client";
import type { QualificationProgressReporter } from "../qualification-progress.js";
import { createBudgetedMcpCaller, sleep } from "./context.js";
import type { QualificationRunBudget } from "./deadline-policy.js";
import { matchesFixturePermissionContract, type FixturePermissionContract } from "./fixture-workspace.js";

export interface FixtureApprovedPermissionRecord {
  approvalId: string;
  title?: string;
  optionId: string;
  matchedRule: string;
  evidenceClass: "qualification_fixture_auto_approval";
}

export async function processMatchingFixturePermissions(input: {
  client: Client;
  budget: QualificationRunBudget;
  workspaceId: string;
  workSessionId: string;
  fixtureContract: FixturePermissionContract;
  resolvedPermissionIds: Set<string>;
  approvedAgentPermissions: FixtureApprovedPermissionRecord[];
  progress: QualificationProgressReporter;
}): Promise<void> {
  const callBudgeted = createBudgetedMcpCaller(input.budget);
  const pending = await callBudgeted(input.client, "list_pending_approvals", { workspaceId: input.workspaceId })
    .catch(() => ({ approvals: [] }));
  const approvals = (pending.approvals as Array<Record<string, unknown>> | undefined) ?? [];
  for (const appr of approvals) {
    const apprId = typeof appr.approvalId === "string"
      ? appr.approvalId
      : typeof appr.id === "string"
        ? appr.id
        : "";
    if (!apprId || input.resolvedPermissionIds.has(apprId)) continue;
    if (appr.workSessionId !== input.workSessionId) continue;
    const match = matchesFixturePermissionContract(appr, input.fixtureContract);
    const title = typeof appr.title === "string" ? appr.title : "";
    if (!match.allowed) {
      input.progress.emit("blocked", "waiting", `Non-fixture approval ${apprId} requires explicit human review (${match.reason})`, {
        workspaceId: input.workspaceId,
        workSessionId: input.workSessionId,
        approvalId: apprId,
      });
      continue;
    }
    const opts = Array.isArray(appr.options) ? appr.options as Array<{ id?: string; effect?: string }> : [];
    const allowOpt = opts.find((o) => o.id === "allow_once" || o.effect === "approve");
    const decision = allowOpt?.id ?? "approve";
    const pres = appr.presentation as { reviewerContextId?: string; deliveryCorrelationId?: string } | undefined;
    const presWorkspaceId = typeof appr.workspaceId === "string" && appr.workspaceId.trim().length > 0
      ? appr.workspaceId
      : input.workspaceId;
    let presCorrId: string | undefined;
    if (presWorkspaceId && pres?.reviewerContextId && pres.deliveryCorrelationId) {
      const presented = await callBudgeted(input.client, "report_approval_presentation", {
        approvalId: apprId,
        workspaceId: presWorkspaceId,
        reviewerContextId: pres.reviewerContextId,
        uiGeneration: "qualify-reviewed-task-fixture-v1",
        deliveryCorrelationId: pres.deliveryCorrelationId,
      });
      presCorrId = String((presented.presentation as Record<string, unknown> | undefined)?.presentationCorrelationId ?? "");
      if (presCorrId) {
        await callBudgeted(input.client, "acknowledge_approval_presentation", {
          approvalId: apprId,
          workspaceId: presWorkspaceId,
          reviewerContextId: pres.reviewerContextId,
          uiGeneration: "qualify-reviewed-task-fixture-v1",
          deliveryCorrelationId: pres.deliveryCorrelationId,
          presentationCorrelationId: presCorrId,
        });
      }
    }
    await callBudgeted(input.client, "provide_policy_approval", {
      approvalId: apprId,
      decision,
      scope: "work_session",
      reason: `Qualification fixture contract matched (${match.reason}) [evidenceClass=qualification_fixture_auto_approval].`,
      ...(presWorkspaceId && pres?.deliveryCorrelationId && presCorrId ? {
        workspaceId: presWorkspaceId,
        uiGeneration: "qualify-reviewed-task-fixture-v1",
        deliveryCorrelationId: pres.deliveryCorrelationId,
        presentationCorrelationId: presCorrId,
      } : {}),
      clientMutationId: `qualify-reviewed-perm-${apprId}`,
    });
    input.resolvedPermissionIds.add(apprId);
    input.approvedAgentPermissions.push({
      approvalId: apprId,
      ...(title ? { title } : {}),
      optionId: decision,
      matchedRule: match.reason,
      evidenceClass: "qualification_fixture_auto_approval",
    });
    input.progress.emit("worker_continuation", "ok", `Granted bounded fixture-contract permission (${match.reason})`, {
      workspaceId: input.workspaceId,
      workSessionId: input.workSessionId,
      approvalId: apprId,
    });
  }
}

export async function waitForQualificationSubmission(input: {
  client: Client;
  budget: QualificationRunBudget;
  workspaceId: string;
  workSessionId: string;
  agentName: string;
  submissionNumber: number;
  timeoutMs: number;
  progress: QualificationProgressReporter;
  approveFixturePermissions?: {
    fixtureContract: FixturePermissionContract;
    resolvedPermissionIds: Set<string>;
    approvedAgentPermissions: FixtureApprovedPermissionRecord[];
  };
}): Promise<{ snap: Record<string, unknown>; sub: Record<string, unknown> }> {
  const callBudgeted = createBudgetedMcpCaller(input.budget);
  const deadline = Date.now() + input.timeoutMs;
  input.progress.emit(
    input.submissionNumber === 1 ? "worker_execution" : "worker_continuation",
    "started",
    `Waiting for submission #${input.submissionNumber} from ${input.agentName}`,
    {
      workspaceId: input.workspaceId,
      workSessionId: input.workSessionId,
      agentName: input.agentName,
    },
  );
  while (Date.now() < deadline) {
    if (input.approveFixturePermissions) {
      await processMatchingFixturePermissions({
        client: input.client,
        budget: input.budget,
        workspaceId: input.workspaceId,
        workSessionId: input.workSessionId,
        fixtureContract: input.approveFixturePermissions.fixtureContract,
        resolvedPermissionIds: input.approveFixturePermissions.resolvedPermissionIds,
        approvedAgentPermissions: input.approveFixturePermissions.approvedAgentPermissions,
        progress: input.progress,
      });
    }
    const snap = await callBudgeted(input.client, "get_work_session_snapshot", { sessionId: input.workSessionId });
    const wsStatus = String(snap.status ?? "");
    const sub = snap.latestSubmission as Record<string, unknown> | undefined;
    if (["failed", "failed_protocol", "cancelled", "rejected"].includes(wsStatus)) {
      input.progress.emit(
        "failed",
        "failed",
        `Work session terminated with status=${wsStatus} while awaiting submission #${input.submissionNumber}`,
        {
          workspaceId: input.workspaceId,
          workSessionId: input.workSessionId,
          agentName: input.agentName,
        },
      );
      throw new Error(`Work session ${input.workSessionId} terminated with status=${wsStatus} before submission #${input.submissionNumber}.`);
    }
    if (snap.status === "awaiting_review" && sub && Number(sub.submissionNumber ?? 1) === input.submissionNumber) {
      input.progress.emit("submission", "ok", `Captured submission #${input.submissionNumber}`, {
        workspaceId: input.workspaceId,
        workSessionId: input.workSessionId,
        submissionId: String(sub.submissionId ?? ""),
        agentName: input.agentName,
      });
      return { snap, sub };
    }
    input.progress.emit(
      input.submissionNumber === 1 ? "worker_execution" : "worker_continuation",
      "waiting",
      `Worker active (workSessionStatus=${wsStatus}, submissions=${sub ? Number(sub.submissionNumber ?? 0) : 0}/${input.submissionNumber})`,
      { workspaceId: input.workspaceId, workSessionId: input.workSessionId, agentName: input.agentName },
    );
    await sleep(2_000);
  }
  throw new Error(`Timed out waiting for submission #${input.submissionNumber} on ${input.workSessionId}`);
}
