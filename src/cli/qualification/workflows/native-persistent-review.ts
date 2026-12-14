/**
 * Canonical native MCP/ACP persistent review loop qualification workflow.
 * Runs a real multi-round reviewed task (Round 1 -> changes_requested ->
 * continuation -> Round 2 -> approve) over native MCP/ACP with zero browser,
 * WebUI, or ChatGPT dependencies.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { flagValue, sleep, type createBudgetedMcpCaller } from "../context.js";
import { importQualificationReceipt } from "../receipt-import.js";
import { deriveNativePersistentReviewSubjectFingerprint } from "../../../qualification/runtime-qualification.js";

export interface NativePersistentReviewContext {
  client: Client;
  callBudgeted: ReturnType<typeof createBudgetedMcpCaller>;
  stateDir: string;
  workspaceId: string;
  markerFile: string;
  task: string;
  agentName?: string;
  timeoutMs: number;
  args: string[];
  serverId: {
    buildId: string;
    serverVersion: string;
    toolSurfaceVersion: string;
  };
  onWorkSessionCreated: (workSessionId: string) => void;
}

export async function runNativePersistentReviewLoop(
  ctx: NativePersistentReviewContext,
): Promise<Record<string, unknown>> {
  const dispatched = await ctx.callBudgeted(ctx.client, "submit_to_coding_agent", {
    task: ctx.task,
    workspaceId: ctx.workspaceId,
    dispatchIntent: "required_delegate",
    qualificationKind: "persistent_review_loop",
    completionPolicy: "reviewer_approval_required",
    ...(ctx.agentName ? { agentName: ctx.agentName } : {}),
  });
  const workSessionId = String(dispatched.workSessionId ?? "");
  if (!workSessionId) {
    throw new Error(`submit_to_coding_agent returned no workSessionId: ${JSON.stringify(dispatched)}`);
  }
  ctx.onWorkSessionCreated(workSessionId);
  const deadline = Date.now() + ctx.timeoutMs;

  const waitForPendingSubmission = async (excludeIds: Set<string>): Promise<Record<string, unknown>> => {
    while (Date.now() < deadline) {
      const detail = await ctx.callBudgeted(ctx.client, "get_work_session", { sessionId: workSessionId }) as Record<string, unknown>;
      const subs = Array.isArray(detail.submissions) ? (detail.submissions as Array<Record<string, unknown>>) : [];
      const pending = subs.find((s) => s.status === "pending" && typeof s.id === "string" && !excludeIds.has(s.id));
      if (pending) return pending;
      const wsStatus = String((detail.session as Record<string, unknown> | undefined)?.status ?? detail.status ?? "");
      if (["rejected", "cancelled", "failed", "failed_protocol"].includes(wsStatus)) {
        throw new Error(`Native persistent review loop ${workSessionId} terminated with status=${wsStatus}`);
      }
      await sleep(1_500);
    }
    throw new Error(`Timed out waiting for submission in native persistent review loop ${workSessionId}`);
  };

  const sub1 = await waitForPendingSubmission(new Set());
  const firstSubmissionId = String(sub1.id);
  const fb1 = await ctx.callBudgeted(ctx.client, "provide_review_feedback", {
    sessionId: workSessionId,
    submissionId: firstSubmissionId,
    verdict: "changes_requested",
    comments: `Round 1 received. Update "${ctx.markerFile}" to contain the exact line "round-2" and finish the turn so Kontrol captures submission #2.`,
    diffSha256: typeof sub1.diffSha256 === "string" ? sub1.diffSha256 : undefined,
    reviewEpoch: typeof sub1.reviewEpoch === "number" ? sub1.reviewEpoch : 1,
    allowedNextActions: ["read_files", "edit_files", "run_commands", "resubmit", "await_feedback"],
  }) as Record<string, unknown>;
  const firstFeedbackId = String(fb1.feedbackId ?? fb1.id ?? `fb1-${firstSubmissionId}`);

  const sub2 = await waitForPendingSubmission(new Set([firstSubmissionId]));
  const secondSubmissionId = String(sub2.id);
  const fb2 = await ctx.callBudgeted(ctx.client, "provide_review_feedback", {
    sessionId: workSessionId,
    submissionId: secondSubmissionId,
    verdict: "approve",
    comments: "Round 2 verified natively via MCP/ACP without WebUI.",
    diffSha256: typeof sub2.diffSha256 === "string" ? sub2.diffSha256 : undefined,
    reviewEpoch: typeof sub2.reviewEpoch === "number" ? sub2.reviewEpoch : 2,
  }) as Record<string, unknown>;
  const secondFeedbackId = String(fb2.feedbackId ?? fb2.id ?? `fb2-${secondSubmissionId}`);

  const receiptPath = resolve(
    flagValue(ctx.args, "--out") ?? join(ctx.stateDir, "qualification", "persistent-review-loop-receipt.json"),
  );
  mkdirSync(dirname(receiptPath), { recursive: true });
  const payload = {
    kind: "persistent_review_loop",
    buildId: ctx.serverId.buildId,
    serverVersion: ctx.serverId.serverVersion,
    toolSurfaceVersion: ctx.serverId.toolSurfaceVersion,
    subjectFingerprint: deriveNativePersistentReviewSubjectFingerprint({
      buildId: ctx.serverId.buildId,
      toolSurfaceVersion: ctx.serverId.toolSurfaceVersion,
      transport: "native_mcp_acp",
    }),
    status: "passed",
    evidence: {
      transport: "native_mcp_acp",
      conversationMode: "native_mcp_acp",
      workSessionId,
      firstSubmissionId,
      secondSubmissionId,
      firstFeedbackId,
      secondFeedbackId,
      reviewVerdicts: ["changes_requested", "approve"],
      completedRounds: 2,
    },
  };
  writeFileSync(receiptPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  return importQualificationReceipt(receiptPath, { strict: true });
}
