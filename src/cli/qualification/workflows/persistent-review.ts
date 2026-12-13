/**
 * Live Gate 2 — `kontrol qualify persistent-review-loop`:
 *
 * Enforces:
 * - K-004: immediate actionable browser-blocker classification in the wait loop
 * - K-006 / K-007 / K-008 / Q-006: exact causal-chain & continuation-consumption
 *   verification via `evidence/continuation-provenance.ts`
 * - Q-005: preserves recoverable blocked/uncertain qualification sessions instead
 *   of unconditionally destroying them in `finally`
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { openDatabase } from "../../../db/client.js";
import { QualificationProgressReporter } from "../../qualification-progress.js";
import {
  callMcpTool,
  connectReviewerMcp,
  fetchLiveServerIdentity,
  flagValue,
  sleep,
  createBudgetedMcpCaller,
} from "../context.js";
import {
  verifyPersistentReviewLoopCausalChain,
  type PersistentQualificationMode,
  type PersistentReviewLoopCausalChain,
} from "../evidence/continuation-provenance.js";
import {
  classifyBrowserTurnBlocker,
  cleanupQualificationWorkSession,
  isRecoverableQualificationBlockerError,
} from "../lifecycle.js";
import { importQualificationReceipt } from "../receipt-import.js";
import { deriveNativePersistentReviewSubjectFingerprint } from "../../../qualification/runtime-qualification.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy } from "../deadline-policy.js";

export {
  verifyPersistentReviewLoopCausalChain,
  type PersistentQualificationMode,
  type PersistentReviewLoopCausalChain,
};

export async function runQualifyPersistentReviewLoop(args: string[]): Promise<Record<string, unknown>> {
  const budget = createQualificationRunBudget(resolveQualificationDeadlinePolicy(args));
  const callBudgeted = createBudgetedMcpCaller(budget);
  const workspacePath = resolve(flagValue(args, "--workspace") ?? process.env.KONTROL_UAT_WORKSPACE ?? process.cwd());
  const agentName = flagValue(args, "--agent") ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT;
  const keepOnFailure = args.includes("--keep-on-failure");
  const rawMode = flagValue(args, "--mode");
  const explicitProvider = flagValue(args, "--provider");
  const useLegacyWebUi = rawMode === "persistent_session_thread"
    || rawMode === "persistent_project_thread"
    || Boolean(explicitProvider);
  const requestedProvider = (explicitProvider ?? process.env.KONTROL_WEBUI_PROVIDER ?? "chatgpt").trim().toLowerCase();
  const requestedMode: PersistentQualificationMode | undefined =
    rawMode === "persistent_session_thread" || rawMode === "persistent_project_thread"
      ? rawMode
      : undefined;
  const timeoutMs = Number(flagValue(args, "--timeout-ms") ?? 600_000);
  const progress = new QualificationProgressReporter({ json: args.includes("--json") });
  const { client, config } = await connectReviewerMcp(budget);
  let qualificationWorkSessionId: string | undefined;
  let primaryError: unknown;

  try {
    const opened = await callBudgeted(client, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    if (!workspaceId) throw new Error("open_workspace returned no workspaceId");
    const serverId = await fetchLiveServerIdentity(client, budget, workspaceId, useLegacyWebUi ? requestedProvider : undefined, {
      conversationMode: requestedMode,
    });

    const markerFile = `.kontrol-qualify-loop-${Date.now()}.txt`;
    const task = [
      `Create or update the disposable qualification file "${markerFile}" in the workspace root.`,
      `On Round 1, write the exact line "round-1" to "${markerFile}" and call submit_for_review.`,
      `When review feedback requests changes, update "${markerFile}" as requested and call submit_for_review again.`,
    ].join(" ");

    if (!useLegacyWebUi) {
      // Canonical native MCP/ACP persistent review loop (zero WebUI / browser dependencies).
      const dispatched = await callBudgeted(client, "submit_to_coding_agent", {
        task,
        workspaceId,
        dispatchIntent: "required_delegate",
        qualificationKind: "persistent_review_loop",
        completionPolicy: "reviewer_approval_required",
        ...(agentName ? { agentName } : {}),
      });
      const workSessionId = String(dispatched.workSessionId ?? "");
      if (!workSessionId) {
        throw new Error(`submit_to_coding_agent returned no workSessionId: ${JSON.stringify(dispatched)}`);
      }
      qualificationWorkSessionId = workSessionId;
      const deadline = Date.now() + timeoutMs;

      const waitForPendingSubmission = async (excludeIds: Set<string>): Promise<Record<string, unknown>> => {
        while (Date.now() < deadline) {
          const detail = await callBudgeted(client, "get_work_session", { sessionId: workSessionId }) as Record<string, unknown>;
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
      const fb1 = await callBudgeted(client, "submit_review_feedback", {
        sessionId: workSessionId,
        submissionId: firstSubmissionId,
        verdict: "changes_requested",
        feedback: `Round 1 received. Update "${markerFile}" to contain the exact line "round-2" and call submit_for_review.`,
        diffSha256: typeof sub1.diffSha256 === "string" ? sub1.diffSha256 : undefined,
        reviewEpoch: typeof sub1.reviewEpoch === "number" ? sub1.reviewEpoch : 1,
        allowedNextActions: ["read_files", "edit_files", "run_commands", "resubmit", "await_feedback"],
      }) as Record<string, unknown>;
      const firstFeedbackId = String(fb1.feedbackId ?? fb1.id ?? `fb1-${firstSubmissionId}`);

      const sub2 = await waitForPendingSubmission(new Set([firstSubmissionId]));
      const secondSubmissionId = String(sub2.id);
      const fb2 = await callBudgeted(client, "submit_review_feedback", {
        sessionId: workSessionId,
        submissionId: secondSubmissionId,
        verdict: "approve",
        feedback: "Round 2 verified natively via MCP/ACP without WebUI.",
        diffSha256: typeof sub2.diffSha256 === "string" ? sub2.diffSha256 : undefined,
        reviewEpoch: typeof sub2.reviewEpoch === "number" ? sub2.reviewEpoch : 2,
      }) as Record<string, unknown>;
      const secondFeedbackId = String(fb2.feedbackId ?? fb2.id ?? `fb2-${secondSubmissionId}`);

      const receiptPath = resolve(
        flagValue(args, "--out") ?? join(config.stateDir, "qualification", "persistent-review-loop-receipt.json"),
      );
      mkdirSync(dirname(receiptPath), { recursive: true });
      const payload = {
        kind: "persistent_review_loop",
        buildId: serverId.buildId,
        serverVersion: serverId.serverVersion,
        toolSurfaceVersion: serverId.toolSurfaceVersion,
        subjectFingerprint: deriveNativePersistentReviewSubjectFingerprint({
          buildId: serverId.buildId,
          toolSurfaceVersion: serverId.toolSurfaceVersion,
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

    const dispatched = await callBudgeted(client, "submit_to_coding_agent", {
      task,
      workspaceId,
      dispatchIntent: "required_delegate",
      qualificationKind: "persistent_review_loop",
      ...(agentName ? { agentName } : {}),
      review: {
        provider: requestedProvider,
        ...(requestedMode ? { conversationMode: requestedMode } : {}),
      },
    });
    const workSessionId = String(dispatched.workSessionId ?? "");
    if (!workSessionId) {
      throw new Error(`submit_to_coding_agent returned no workSessionId: ${JSON.stringify(dispatched)}`);
    }
    qualificationWorkSessionId = workSessionId;
    if (dispatched.reviewDeliveryTransport !== "native_cdp" || !dispatched.reviewThreadId) {
      throw new Error(
        `Gate 2 failed: ordinary delegation did not attach native_cdp persistent review thread. `
        + `Got transport=${String(dispatched.reviewDeliveryTransport)} thread=${String(dispatched.reviewThreadId)}`,
      );
    }
    if (requestedMode === "persistent_project_thread" && !dispatched.webuiProjectBindingId) {
      throw new Error("Gate 2 failed: persistent_project_thread requires an existing verified WebUI Project binding.");
    }

    const deadline = Date.now() + timeoutMs;
    const db = openDatabase(config.stateDir);
    try {
      while (Date.now() < deadline) {
        const wsRow = db.sqlite.prepare("select status from work_sessions where id = ?").get(workSessionId) as { status?: string } | undefined;
        if (wsRow?.status === "approved") break;
        if (wsRow?.status && ["rejected", "cancelled", "failed", "failed_protocol"].includes(wsRow.status)) {
          throw new Error(`Persistent review loop work session ${workSessionId} terminated with status=${wsRow.status}`);
        }
        const latestTurn = db.sqlite.prepare(`
          select t.id, t.state, t.error_code as errorCode,
                 t.delivery_phase as deliveryPhase, t.draft_present as draftPresent
            from review_browser_turns t
            join review_threads rt on rt.id = t.review_thread_id
            join review_routes rr on rr.id = rt.route_id
           where rr.work_session_id = ?
           order by t.created_at desc
           limit 1
        `).get(workSessionId) as {
          id?: string;
          state?: string;
          errorCode?: string | null;
          deliveryPhase?: string | null;
          draftPresent?: number | null;
        } | undefined;
        if (latestTurn) {
          const blocker = classifyBrowserTurnBlocker(latestTurn);
          if (blocker?.shouldAbortWait) {
            progress.emit("blocked", "blocked", `[${blocker.category}] ${blocker.recoveryAction}`, {
              workspaceId,
              workSessionId,
              ...(latestTurn.id ? { deliveryId: latestTurn.id } : {}),
            });
            throw new Error(`Persistent review loop blocked [${blocker.category}]: ${blocker.recoveryAction}`);
          }
        }
        await sleep(2_000);
      }
    } finally {
      db.close();
    }

    const chain = verifyPersistentReviewLoopCausalChain(
      config.stateDir,
      workSessionId,
      workspaceId,
      requestedMode,
    );

    const finalIdentity = await fetchLiveServerIdentity(client, budget, workspaceId, chain.webuiProvider, {
      conversationMode: chain.conversationMode,
      settlementMode: chain.settlementMode === "reviewer_only" ? "reviewer_only" : "delivery_scoped_client",
      returnPathPrincipalId: chain.principalId,
      connectorIdentity: chain.connectorIdentity,
    });
    if (finalIdentity.buildId !== serverId.buildId || finalIdentity.toolSurfaceVersion !== serverId.toolSurfaceVersion) {
      throw new Error("Server buildId or toolSurfaceVersion drifted during persistent-review-loop qualification.");
    }

    const receiptPath = join(config.stateDir, "qualification", "persistent-review-loop-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    const payload = {
      kind: "persistent_review_loop" as const,
      buildId: finalIdentity.buildId,
      serverVersion: finalIdentity.serverVersion,
      toolSurfaceVersion: finalIdentity.toolSurfaceVersion,
      subjectFingerprint: finalIdentity.webuiSubjectFingerprint,
      status: "passed" as const,
      workspaceSessionId: workspaceId,
      workSessionId,
      provider: chain.webuiProvider,
      browserProfileId: chain.browserProfileId,
      browserAuthRevision: typeof finalIdentity.webuiSubject.browserAuthRevision === "string"
        ? finalIdentity.webuiSubject.browserAuthRevision
        : undefined,
      ...(chain.webuiProjectBindingId ? { webuiProjectBindingId: chain.webuiProjectBindingId } : {}),
      ...(chain.bindingRevision !== undefined ? { webuiProjectBindingRevision: String(chain.bindingRevision) } : {}),
      evidence: {
        buildId: finalIdentity.buildId,
        provider: chain.webuiProvider,
        conversationMode: chain.conversationMode,
        workspaceProjectId: chain.workspaceProjectId,
        ...(chain.webuiProjectBindingId ? { webuiProjectBindingId: chain.webuiProjectBindingId } : {}),
        ...(chain.bindingRevision !== undefined ? { bindingRevision: chain.bindingRevision } : {}),
        reviewThreadId: chain.reviewThreadId,
        routeEpoch: chain.routeEpoch,
        conversationKey: chain.conversationKey,
        conversationFingerprint: chain.conversationFingerprint,
        firstSubmissionId: chain.firstSubmissionId,
        secondSubmissionId: chain.secondSubmissionId,
        firstHandoffId: chain.firstHandoffId,
        secondHandoffId: chain.secondHandoffId,
        firstAttemptId: chain.firstAttemptId,
        secondAttemptId: chain.secondAttemptId,
        firstSettlementCommitId: chain.firstSettlementCommitId,
        secondSettlementCommitId: chain.secondSettlementCommitId,
        firstFeedbackId: chain.firstFeedbackId,
        secondFeedbackId: chain.secondFeedbackId,
        reviewVerdicts: [chain.firstFeedbackVerdict, chain.secondFeedbackVerdict],
        deliveryIds: [chain.firstAttemptId, chain.secondAttemptId],
        continuationId: chain.continuationId,
        secondDispatchAttemptNumber: chain.secondDispatchAttemptNumber,
        terminalEventType: chain.terminalEventType,
        completedRounds: chain.completedRounds,
        workerExecutionIdentities: chain.workerExecutionIdentities,
        ...(chain.settlementMode ? { settlementMode: chain.settlementMode } : {}),
        ...(chain.principalId ? { authenticatedSettlementPrincipalId: chain.principalId } : {}),
        ...(chain.connectorIdentity ? { authenticatedConnectorIdentity: chain.connectorIdentity } : {}),
        managedContextSha256: typeof finalIdentity.webuiSubject.managedContextSha256 === "string"
          ? finalIdentity.webuiSubject.managedContextSha256
          : undefined,
      },
    };
    writeFileSync(receiptPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    return importQualificationReceipt(receiptPath, { strict: true });
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    const preserveForRecovery = Boolean(
      primaryError
      && qualificationWorkSessionId
      && (keepOnFailure || isRecoverableQualificationBlockerError(primaryError)),
    );
    let cleanupErr: unknown;
    try {
      if (preserveForRecovery) {
        progress.emit(
          "blocked",
          "blocked",
          `Preserved persistent-review-loop fixture ${qualificationWorkSessionId} for recovery. Run 'kontrol qualify inspect ${qualificationWorkSessionId}', 'kontrol qualify resume ${qualificationWorkSessionId}', or 'kontrol qualify cancel ${qualificationWorkSessionId}'.`,
          { workSessionId: qualificationWorkSessionId },
        );
      } else {
        await cleanupQualificationWorkSession({
          client,
          stateDir: config.stateDir,
          workSessionId: qualificationWorkSessionId,
          label: "persistent-review-loop",
        });
      }
    } catch (err) {
      cleanupErr = err;
    } finally {
      await client.close().catch(() => undefined);
    }
    if (cleanupErr && !primaryError) {
      throw cleanupErr;
    }
  }
}
