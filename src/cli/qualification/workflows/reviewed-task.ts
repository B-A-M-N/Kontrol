/**
 * Live `kontrol qualify reviewed-task` workflow.
 *
 * Enforces:
 * - K-004 immediate browser-blocker classification (`classifyBrowserTurnBlocker`)
 * - K-005 canonical persistent conversation mode propagation
 * - Q-005 preserves recoverable blocked/uncertain qualification fixtures instead
 *   of unconditionally destroying them in `finally`
 * - Section 6 explicit `FixturePermissionContract`
 * - Section 8 independent verification of BOTH settlement commits and BOTH
 *   `work_session_feedback` rows (`changes_requested` -> `approve`)
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadKontrolFiles } from "../../../user-config.js";
import { deriveAgentSubjectFingerprint } from "../../../qualification/runtime-qualification.js";
import { QualificationProgressReporter } from "../../qualification-progress.js";
import {
  createBudgetedMcpCaller,
  claimPendingReviewHandoffIfPresent,
  connectReviewerMcp,
  fetchLiveServerIdentity,
  flagValue,
  sleep,
} from "../context.js";
import {
  createReviewedTaskFixturePermissionContract,
  prepareQualificationWorkspace,
} from "../fixture-workspace.js";
import {
  waitForQualificationSubmission,
  type FixtureApprovedPermissionRecord,
} from "../fixture-permission-authority.js";
import {
  cleanupQualificationWorkSession,
  isRecoverableQualificationBlockerError,
} from "../lifecycle.js";
import { preflightWebUiQualification, verifyPersistedWebUiRoute } from "../preflight.js";
import { verifyReviewedTaskExecutionProvenance } from "../evidence/execution-provenance.js";
import {
  verifyTwoRoundSettlementCommits,
  waitForSettlementCommitCount,
} from "../evidence/settlement-chain.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy } from "../deadline-policy.js";
import { importQualificationReceipt } from "../receipt-import.js";

export async function runQualifyReviewedTask(args: string[]): Promise<Record<string, unknown>> {
  const webuiSupervised = args.includes("--webui-supervised");
  const keepOnFailure = args.includes("--keep-on-failure");
  const webuiProvider = (flagValue(args, "--webui-provider") ?? process.env.KONTROL_WEBUI_PROVIDER ?? "chatgpt").trim().toLowerCase();
  const webuiMode = (flagValue(args, "--mode") as
    | "isolated_review"
    | "persistent_session_thread"
    | "persistent_project_thread"
    | "pinned_conversation"
    | undefined);
  const webuiSettlementMode = (flagValue(args, "--settlement-mode") === "reviewer_only"
    ? "reviewer_only"
    : "delivery_scoped_client") as "reviewer_only" | "delivery_scoped_client";
  const files = loadKontrolFiles(process.env);
  const perProviderCfg = files.config.webuiReturnPaths?.[webuiProvider];
  const requestedReturnPathPrincipalId =
    flagValue(args, "--principal-id")
    ?? (webuiSettlementMode === "delivery_scoped_client"
      ? (perProviderCfg?.authenticatedPrincipalId ?? files.config.webuiReturnPathPrincipalId ?? process.env.KONTROL_WEBUI_RETURN_PATH_PRINCIPAL_ID?.trim())
      : undefined);
  const requestedConnectorIdentity =
    flagValue(args, "--connector-id")
    ?? (webuiSettlementMode === "delivery_scoped_client"
      ? (perProviderCfg?.connectorIdentity ?? files.config.webuiConnectorIdentity ?? process.env.KONTROL_WEBUI_CONNECTOR_IDENTITY?.trim())
      : undefined);
  const progress = new QualificationProgressReporter({ json: args.includes("--json") });
  const ws = prepareQualificationWorkspace(args, "reviewed-task");
  const workspacePath = ws.workspacePath;
  const fixtureContract = createReviewedTaskFixturePermissionContract(workspacePath);
  const agentName = flagValue(args, "--agent") ?? process.env.KONTROL_REVIEWED_TASK_UAT_AGENT ?? "hermes-agent";
  const expectedProvider = flagValue(args, "--provider") ?? process.env.KONTROL_HERMES_EXPECTED_PROVIDER;
  const expectedModel = flagValue(args, "--model") ?? process.env.KONTROL_HERMES_EXPECTED_MODEL;
  const deadlinePolicy = resolveQualificationDeadlinePolicy(args);
  const budget = createQualificationRunBudget(deadlinePolicy);
  const callBudgeted = createBudgetedMcpCaller(budget);
  const submissionAllowance = () => Math.min(deadlinePolicy.executionMs, budget.remainingMs());
  const settlementAllowance = () => Math.min(deadlinePolicy.reviewMs, budget.remainingMs());
  const { client, config } = await connectReviewerMcp(budget);
  let qualificationWorkSessionId: string | undefined;
  let primaryError: unknown;

  try {
    progress.emit("core_readiness", "started", `Checking agent ${agentName} availability`, {
      agentName,
      ...(webuiSupervised ? { provider: webuiProvider, settlementMode: webuiSettlementMode } : {}),
    });
    const discovered = await callBudgeted(client, "discover_agents", {});
    const agentList = (discovered.agents ?? discovered.data ?? discovered) as Array<Record<string, unknown>> | undefined;
    const candidate = Array.isArray(agentList)
      ? agentList.find((a) => a.name === agentName || a.id === agentName)
      : undefined;
    if (!candidate) throw new Error(`Agent ${agentName} is not registered.`);
    if (candidate.healthy !== true || candidate.dispatchable !== true) {
      throw new Error(
        `Agent ${agentName} must be healthy and dispatchable (healthy=${String(candidate.healthy)}, dispatchable=${String(candidate.dispatchable)}).`,
      );
    }

    progress.emit("workspace", "started", `Opening disposable qualification workspace ${workspacePath}`, { agentName });
    const opened = await callBudgeted(client, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    if (!workspaceId) throw new Error("open_workspace did not return a workspaceId");
    const serverId = await fetchLiveServerIdentity(
      client,
      budget,
      workspaceId,
      webuiSupervised ? webuiProvider : undefined,
      webuiSupervised ? {
        conversationMode: webuiMode,
        settlementMode: webuiSettlementMode,
        returnPathPrincipalId: requestedReturnPathPrincipalId,
        connectorIdentity: requestedConnectorIdentity,
      } : undefined,
    );
    progress.emit("workspace", "ok", `Workspace opened on build=${serverId.buildId}`, { workspaceId, agentName });

    if (webuiSupervised) {
      await preflightWebUiQualification({
        client,
        config,
        files,
        workspaceId,
        serverId,
        provider: webuiProvider,
        conversationMode: webuiMode,
        settlementMode: webuiSettlementMode,
        requestedReturnPathPrincipalId,
        requestedConnectorIdentity,
        progress,
      });
    }

    const approvedAgentPermissions: FixtureApprovedPermissionRecord[] = [];
    const resolvedPermissionIds = new Set<string>();
    const firstTask = [
      "Inspect this workspace and the failing test. Do NOT modify any files during this first turn.",
      "Read math.js and math.test.js, summarize your findings, and finish this turn so Kontrol's review barrier captures submission #1.",
      "Do not declare the task completed and do not request policy approvals.",
    ].join(" ");

    progress.emit("work_session", "started", `Dispatching ${agentName} via submit_to_coding_agent`, {
      workspaceId,
      agentName,
      ...(webuiSupervised ? { provider: webuiProvider, settlementMode: webuiSettlementMode } : {}),
    });
    const dispatched = await callBudgeted(client, "submit_to_coding_agent", {
      task: firstTask,
      taskKind: "implementation",
      workspaceId,
      agentName,
      dispatchIntent: "required_delegate",
      completionPolicy: "webui_approval_required",
      qualificationKind: "reviewed_task_real_agent",
      ...(webuiSupervised ? {
        review: {
          transport: "native_cdp",
          provider: webuiProvider,
          settlementMode: webuiSettlementMode,
          ...(webuiMode ? { conversationMode: webuiMode } : {}),
          ...(requestedReturnPathPrincipalId ? { expectedReturnPathPrincipalId: requestedReturnPathPrincipalId } : {}),
          ...(requestedConnectorIdentity ? { expectedConnectorIdentity: requestedConnectorIdentity } : {}),
        },
      } : {}),
      clientMutationId: `qualify-reviewed-first-${Date.now()}`,
    });
    const workSessionId = String(dispatched.workSessionId ?? "");
    if (!workSessionId) throw new Error("submit_to_coding_agent returned no workSessionId");
    qualificationWorkSessionId = workSessionId;
    const reviewRouteId = typeof dispatched.reviewRouteId === "string" ? dispatched.reviewRouteId : undefined;
    let observedConversationMode: string | undefined = webuiMode;
    progress.emit("work_session", "ok", `Created work session and dispatched ${agentName}`, {
      workspaceId,
      workSessionId,
      ...(reviewRouteId ? { routeId: reviewRouteId } : {}),
      agentName,
    });
    if (webuiSupervised) {
      observedConversationMode = verifyPersistedWebUiRoute({
        stateDir: config.stateDir,
        workspaceId,
        workSessionId,
        dispatchedTransport: dispatched.reviewDeliveryTransport,
        provider: webuiProvider,
        conversationMode: webuiMode,
        settlementMode: webuiSettlementMode,
        requestedReturnPathPrincipalId,
        requestedConnectorIdentity,
        progress,
      }).observedConversationMode;
    }

    const first = await waitForQualificationSubmission({
      client,
      budget,
      workspaceId,
      workSessionId,
      agentName,
      submissionNumber: 1,
      timeoutMs: submissionAllowance(),
      progress,
    });
    const submission1 = first.sub;
    const exec1 = first.snap.execution as Record<string, unknown> | undefined;
    const isHermesAdapter = exec1?.adapter === "hermes" || exec1?.adapter === "hermes-native";
    if (
      !exec1
      || typeof exec1 !== "object"
      || typeof exec1.agentId !== "string"
      || (isHermesAdapter ? !exec1.providerConfigSha256 : (!exec1.providerConfigSha256 && !exec1.executionIdentitySha256))
    ) {
      throw new Error(`get_work_session_snapshot must return trusted execution identity (got ${JSON.stringify(exec1)})`);
    }
    if (expectedProvider && exec1.provider !== expectedProvider) {
      throw new Error(`Expected provider ${expectedProvider}, got ${String(exec1.provider)}`);
    }
    if (expectedModel && exec1.model !== expectedModel) {
      throw new Error(`Expected model ${expectedModel}, got ${String(exec1.model)}`);
    }
    if (Number(submission1.additions ?? 0) !== 0 || Number(submission1.removals ?? 0) !== 0) {
      throw new Error(
        `Submission #1 must have 0 changed lines in a clean fixture (additions=${String(submission1.additions)}, removals=${String(submission1.removals)})`,
      );
    }

    const review1 = await callBudgeted(client, "get_review_submission", { sessionId: workSessionId });
    const firstSubmissionId = String(review1.submissionId ?? submission1.submissionId ?? "");
    if (!firstSubmissionId) throw new Error("Submission #1 is missing submissionId");
    const firstEpoch = Number(review1.reviewEpoch ?? submission1.reviewEpoch ?? 1);

    let firstSettlementCommit: Record<string, unknown> | undefined;
    let secondSettlementCommit: Record<string, unknown> | undefined;
    if (webuiSupervised) {
      const commitsAfterRound1 = await waitForSettlementCommitCount({
        stateDir: config.stateDir,
        workspaceId,
        workSessionId,
        reviewRouteId,
        provider: webuiProvider,
        settlementMode: webuiSettlementMode,
        expectedCount: 1,
        timeoutMs: settlementAllowance(),
        progress,
      });
      firstSettlementCommit = commitsAfterRound1[0];
    } else {
      await claimPendingReviewHandoffIfPresent(client, config.stateDir, workSessionId, firstSubmissionId, firstEpoch, budget, undefined);
      const claimedSnap1 = await callBudgeted(client, "get_work_session_snapshot", { sessionId: workSessionId });
      const reviewerActions = (claimedSnap1.reviewerActions ?? {}) as Record<string, { enabled?: boolean }>;
      for (const action of ["approve", "requestChanges", "reject"]) {
        if (reviewerActions[action]?.enabled !== true) {
          throw new Error(`${action} must be enabled on a pending submission`);
        }
      }
      if (reviewerActions.handoff?.enabled !== false) {
        throw new Error("standalone handoff action must be fenced while awaiting review without changes_requested");
      }
      await callBudgeted(client, "provide_review_feedback", {
        sessionId: workSessionId,
        submissionId: firstSubmissionId,
        diffSha256: String(review1.diffSha256 ?? submission1.diffSha256 ?? ""),
        reviewEpoch: firstEpoch,
        verdict: "changes_requested",
        comments: "Fix add(a, b) in math.js so it returns a + b and the supplied test passes. Run npm test and finish your turn.",
        allowedNextActions: ["read_files", "edit_files", "run_commands", "resubmit", "await_feedback", "cancel"],
        clientMutationId: `qualify-reviewed-changes-${Date.now()}`,
      });
    }

    const second = await waitForQualificationSubmission({
      client,
      budget,
      workspaceId,
      workSessionId,
      agentName,
      submissionNumber: 2,
      timeoutMs: submissionAllowance(),
      progress,
      approveFixturePermissions: { fixtureContract, resolvedPermissionIds, approvedAgentPermissions },
    });
    const secondSubmissionId = String(second.sub.submissionId ?? "");
    if (!secondSubmissionId || secondSubmissionId === firstSubmissionId) {
      throw new Error("Continuation must produce a distinct second submissionId");
    }
    if (Number(second.sub.reviewEpoch ?? 2) <= Number(submission1.reviewEpoch ?? 1)) {
      throw new Error("Review epoch must advance on resubmission");
    }
    const exec2 = second.snap.execution as Record<string, unknown> | undefined;
    if (exec2?.agentId !== exec1.agentId || exec2?.provider !== exec1.provider || exec2?.model !== exec1.model) {
      throw new Error(`Continuation execution identity drifted (turn1=${JSON.stringify(exec1)}, turn2=${JSON.stringify(exec2)})`);
    }

    const review2 = await callBudgeted(client, "get_review_submission", { sessionId: workSessionId });
    const patch2 = String(review2.patch ?? "");
    if (!/add\(a,\s*b\)/.test(patch2) || !/a\s*\+\s*b/.test(patch2)) {
      throw new Error(`Submission #2 diff does not contain the expected add(a, b) fix:\n${patch2}`);
    }
    const testOutput = execFileSync("npm", ["test"], { cwd: workspacePath, encoding: "utf8", timeout: 120_000 });
    if (!/pass|ok/i.test(testOutput)) throw new Error(`Fixture npm test did not pass:\n${testOutput}`);

    const secondReviewSubId = String(review2.submissionId ?? secondSubmissionId);
    const secondEpoch = Number(review2.reviewEpoch ?? second.sub.reviewEpoch ?? 2);
    if (webuiSupervised) {
      const commitsAfterRound2 = await waitForSettlementCommitCount({
        stateDir: config.stateDir,
        workspaceId,
        workSessionId,
        reviewRouteId,
        provider: webuiProvider,
        settlementMode: webuiSettlementMode,
        expectedCount: 2,
        timeoutMs: settlementAllowance(),
        progress,
      });
      secondSettlementCommit = commitsAfterRound2[1];
      const approveDeadline = Date.now() + 60_000;
      while (Date.now() < approveDeadline) {
        const snap = await callBudgeted(client, "get_work_session_snapshot", { sessionId: workSessionId });
        if (snap.status === "approved") break;
        await sleep(1_500);
      }
    } else {
      await claimPendingReviewHandoffIfPresent(client, config.stateDir, workSessionId, secondReviewSubId, secondEpoch, budget, undefined);
      await callBudgeted(client, "provide_review_feedback", {
        sessionId: workSessionId,
        submissionId: secondReviewSubId,
        diffSha256: String(review2.diffSha256 ?? second.sub.diffSha256 ?? ""),
        reviewEpoch: secondEpoch,
        verdict: "approve",
        clientMutationId: `qualify-reviewed-approve-${Date.now()}`,
      });
    }

    const final = await callBudgeted(client, "get_work_session_snapshot", { sessionId: workSessionId });
    if (final.status !== "approved") throw new Error(`Expected approved terminal status, got ${String(final.status)}`);
    const latestSub = final.latestSubmission as Record<string, unknown> | undefined;
    if (latestSub?.status !== "reviewed") throw new Error(`Expected latestSubmission.status === 'reviewed', got ${String(latestSub?.status)}`);
    if (final.hasMission !== false) throw new Error("Ordinary reviewed work must not attach a mission");

    const provenance = verifyReviewedTaskExecutionProvenance({
      stateDir: config.stateDir,
      workSessionId,
      agentId: String(exec1.agentId),
      firstSubmissionId,
      secondSubmissionId: secondReviewSubId,
    });
    const verifiedSettlement = webuiSupervised
      ? verifyTwoRoundSettlementCommits(firstSettlementCommit, secondSettlementCommit)
      : undefined;

    const subjectFingerprint = deriveAgentSubjectFingerprint("reviewed_task_real_agent", {
      buildId: serverId.buildId,
      agentId: String(exec1.agentId),
      agentGeneration: typeof exec1.adapterGeneration === "string" ? exec1.adapterGeneration : undefined,
      runtimeGeneration: typeof exec1.runtimeGeneration === "string" ? exec1.runtimeGeneration : undefined,
      provider: typeof exec1.provider === "string" ? exec1.provider : undefined,
      model: typeof exec1.model === "string" ? exec1.model : undefined,
      providerConfigSha256: typeof exec1.providerConfigSha256 === "string" ? exec1.providerConfigSha256 : undefined,
      ...(verifiedSettlement ? {
        executionMode: "webui_supervised" as const,
        reviewerProvider: webuiProvider,
        deliveryTransport: "native_cdp",
        settlementMode: verifiedSettlement.observedSettlementMode,
        authenticatedReturnPathPrincipal: verifiedSettlement.observedSettlementPrincipal,
        connectorIdentity: verifiedSettlement.observedConnectorIdentity,
      } : {
        executionMode: "direct_reviewer" as const,
      }),
    });
    progress.emit("terminal_verification", "ok", `Verified 2-round execution & recording ${webuiSupervised ? "webui_supervised" : "direct_reviewer"} receipt`, {
      workspaceId,
      workSessionId,
      agentName,
      ...(verifiedSettlement ? { provider: webuiProvider, settlementMode: verifiedSettlement.observedSettlementMode } : {}),
    });

    const receiptPath = join(config.stateDir, "qualification", "reviewed-task-uat-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    writeFileSync(receiptPath, `${JSON.stringify({
      kind: "reviewed_task_real_agent",
      buildId: serverId.buildId,
      serverVersion: serverId.serverVersion,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      subjectFingerprint,
      status: "passed",
      workspaceSessionId: workspaceId,
      workSessionId,
      agentId: exec1.agentId,
      agentName: exec1.agentName ?? agentName,
      agentGeneration: exec1.adapterGeneration,
      provider: exec1.provider,
      model: exec1.model,
      providerConfigSha256: exec1.providerConfigSha256,
      createdAt: new Date().toISOString(),
      evidence: {
        workSessionId,
        logicalRunId: provenance.logicalRunId,
        firstSubmissionId,
        secondSubmissionId,
        firstSubmissionProducerAttempt: 1,
        secondSubmissionProducerAttempt: 2,
        submission1Files: provenance.submission1Files,
        submission2Files: provenance.submission2Files,
        approvedAgentPermissions,
        fixturePermissionEvidenceClass: "qualification_fixture_auto_approval",
        attemptIdentities: provenance.attemptIdentities,
        continuationObserved: true,
        reviewVerdicts: provenance.observedVerdicts,
        executionIdentitySha256: exec1.executionIdentitySha256,
        identitySource: exec1.identitySource,
        executionIdentitySource: exec1.executionIdentitySource,
        adapter: exec1.adapter,
        fixtureVerification: { command: "npm test", passed: true },
        execution: exec1,
        ...(verifiedSettlement ? {
          webuiSupervised: true,
          webuiProvider,
          ...(observedConversationMode ? { conversationMode: observedConversationMode } : {}),
          authenticatedSettlement: true,
          settlementMode: verifiedSettlement.observedSettlementMode,
          authenticatedSettlementPrincipalId: verifiedSettlement.observedSettlementPrincipal,
          ...(verifiedSettlement.observedConnectorIdentity ? { authenticatedConnectorIdentity: verifiedSettlement.observedConnectorIdentity } : {}),
          firstDeliveryId: String(firstSettlementCommit?.deliveryId ?? ""),
          secondDeliveryId: String(secondSettlementCommit?.deliveryId ?? ""),
          firstSettlementCommitId: String(firstSettlementCommit?.outcomeId ?? firstSettlementCommit?.deliveryId ?? ""),
          secondSettlementCommitId: String(secondSettlementCommit?.outcomeId ?? secondSettlementCommit?.deliveryId ?? ""),
          settlementCommits: [firstSettlementCommit, secondSettlementCommit].filter(Boolean),
        } : {}),
      },
    }, null, 2)}\n`, { mode: 0o600 });
    return importQualificationReceipt(receiptPath, { strict: true });
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    // Q-005: preserve recoverable blocked/uncertain qualification fixtures so
    // the operator can inspect, resolve, and resume them instead of losing state.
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
          `Preserved qualification fixture ${qualificationWorkSessionId} (workspace=${workspacePath}) for recovery. Run 'kontrol qualify inspect ${qualificationWorkSessionId}', 'kontrol qualify resume ${qualificationWorkSessionId}', or 'kontrol qualify cancel ${qualificationWorkSessionId}'.`,
          { workSessionId: qualificationWorkSessionId },
        );
      } else {
        await cleanupQualificationWorkSession({
          client,
          stateDir: config.stateDir,
          workSessionId: qualificationWorkSessionId,
          label: "reviewed-task",
        });
      }
    } catch (err) {
      cleanupErr = err;
    } finally {
      await client.close().catch(() => undefined);
      if (!preserveForRecovery) {
        ws.cleanup();
      }
    }
    if (cleanupErr && !primaryError) {
      throw cleanupErr;
    }
  }
}
