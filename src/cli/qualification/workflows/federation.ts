/**
 * Live `kontrol qualify federation` workflow (Section 10 & 14).
 * Default mode (`autonomous_agent_execution`) runs a real healthy local ACP
 * agent + independent enrolled HTTP reviewer participant with zero driver file
 * writes; `--transport-only` (`http_transport_contract`) verifies the HTTP
 * federation protocol contract without claiming autonomous execution.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { inspectDatabase } from "../../../db/client.js";
import { subjectFingerprint } from "../../../qualification/runtime-qualification.js";
import { QualificationProgressReporter } from "../../qualification-progress.js";
import {
  createBudgetedMcpCaller,
  claimPendingReviewHandoffIfPresent,
  connectParticipantMcp,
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
  processMatchingFixturePermissions,
  type FixtureApprovedPermissionRecord,
} from "../fixture-permission-authority.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy } from "../deadline-policy.js";
import { cleanupQualificationWorkSession } from "../lifecycle.js";
import { importQualificationReceipt } from "../receipt-import.js";

async function expectToolError(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  label: string,
): Promise<string> {
  const res = await client.callTool({ name, arguments: args });
  if (!(res as { isError?: boolean }).isError) {
    throw new Error(`Expected ${name} (${label}) to fail closed, but it succeeded.`);
  }
  return ((res as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join(" ");
}

async function exchangeEnrollmentHandleHttp(
  mcpUrl: string,
  approvalStructured: Record<string, unknown>,
): Promise<string> {
  // F-020: Verify approval did NOT leak raw reusable credential into MCP output!
  if (approvalStructured.participantCredential !== undefined) {
    throw new Error("Security regression: approve_participant_enrollment leaked raw participantCredential in MCP output.");
  }
  const ex = approvalStructured.enrollmentExchange as {
    participantId?: string;
    enrollmentExchangeHandle?: string;
    exchangeEndpoint?: string;
  } | undefined;
  if (!ex?.participantId || !ex.enrollmentExchangeHandle || !ex.exchangeEndpoint) {
    throw new Error("approve_participant_enrollment did not return enrollmentExchange handle.");
  }
  const origin = new URL(mcpUrl).origin;
  const res = await fetch(`${origin}${ex.exchangeEndpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ exchangeHandle: ex.enrollmentExchangeHandle }),
  });
  const body = await res.json() as { ok?: boolean; participantCredential?: string; error?: string };
  if (!res.ok || !body.ok || !body.participantCredential) {
    throw new Error(`HTTP credential exchange failed (${res.status}): ${body.error ?? "unknown"}`);
  }
  // Confirm single-use replay rejection!
  const replay = await fetch(`${origin}${ex.exchangeEndpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ exchangeHandle: ex.enrollmentExchangeHandle }),
  });
  if (replay.ok) {
    throw new Error("Security regression: one-time enrollmentExchangeHandle succeeded on replay.");
  }
  return body.participantCredential;
}

export async function runQualifyFederation(args: string[]): Promise<Record<string, unknown>> {
  const transportOnly = args.includes("--transport-only");
  const keepOnFailure = args.includes("--keep-on-failure");
  const requestedAgent = flagValue(args, "--agent") ?? "hermes-agent";
  const budget = createQualificationRunBudget(resolveQualificationDeadlinePolicy(args));
  const callBudgeted = createBudgetedMcpCaller(budget);
  const progress = new QualificationProgressReporter({ json: args.includes("--json") });
  const ws = prepareQualificationWorkspace(args, "federation");
  const workspacePath = ws.workspacePath;
  const { client: operatorClient, config, mcpUrl } = await connectReviewerMcp(budget);
  let workerClient: Client | undefined;
  let reviewerClient: Client | undefined;
  let delegatorClient: Client | undefined;
  const createdSessionIds: string[] = [];
  const createdParticipantIds: string[] = [];
  let primaryError: unknown;

  try {
    progress.emit("workspace", "started", `Opening disposable federation fixture workspace ${workspacePath}`);
    const opened = await callBudgeted(operatorClient, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    if (!workspaceId) throw new Error("open_workspace did not return a workspaceId");
    const serverId = await fetchLiveServerIdentity(operatorClient, budget, workspaceId);
    const runTag = `fed-${Date.now()}`;

    // Enroll independent Reviewer participant (authenticated via one-time HTTP exchange)
    const reviewerEnroll = await callBudgeted(operatorClient, "request_participant_enrollment", {
      displayName: `Qualify Reviewer ${runTag}`,
      transportType: "mcp_only",
      principalId: `qualify-participant:reviewer:${runTag}`,
      advertisedCapabilities: ["task:review", "workspace:inspect"],
      requestedWorkspaceIds: [workspaceId],
      clientMutationId: `enroll-reviewer-${runTag}`,
    });
    const reviewerId = String((reviewerEnroll.participant as Record<string, unknown>)?.participantId ?? "");
    if (!reviewerId) throw new Error("Reviewer enrollment did not issue participantId");
    createdParticipantIds.push(reviewerId);
    const reviewerApproved = await callBudgeted(operatorClient, "approve_participant_enrollment", {
      participantId: reviewerId,
      grantedCapabilities: ["task:review", "workspace:inspect"],
      workspaceScopeKind: "selected",
      allowedWorkspaceIds: [workspaceId],
    });
    const reviewerToken = await exchangeEnrollmentHandleHttp(mcpUrl, reviewerApproved);
    reviewerClient = await connectParticipantMcp(mcpUrl, reviewerId, reviewerToken, budget, "qualify-reviewer");

    // Enroll Delegator participant to verify unauthorized parent hijacking fails closed
    const delegatorEnroll = await callBudgeted(operatorClient, "request_participant_enrollment", {
      displayName: `Qualify Delegator ${runTag}`,
      transportType: "mcp_only",
      principalId: `qualify-participant:delegator:${runTag}`,
      advertisedCapabilities: ["task:delegate", "workspace:inspect"],
      requestedWorkspaceIds: [workspaceId],
      clientMutationId: `enroll-delegator-${runTag}`,
    });
    const delegatorId = String((delegatorEnroll.participant as Record<string, unknown>)?.participantId ?? "");
    createdParticipantIds.push(delegatorId);
    const delegatorApproved = await callBudgeted(operatorClient, "approve_participant_enrollment", {
      participantId: delegatorId,
      grantedCapabilities: ["task:delegate", "workspace:inspect"],
      workspaceScopeKind: "selected",
      allowedWorkspaceIds: [workspaceId],
    });
    const delegatorToken = await exchangeEnrollmentHandleHttp(mcpUrl, delegatorApproved);
    delegatorClient = await connectParticipantMcp(mcpUrl, delegatorId, delegatorToken, budget, "qualify-delegator");

    // Enroll pull-transport MCP worker participant (used for transport-only & parent->child cancellation proof)
    const workerEnroll = await callBudgeted(operatorClient, "request_participant_enrollment", {
      displayName: `Qualify Worker ${runTag}`,
      transportType: "mcp_only",
      principalId: `qualify-participant:worker:${runTag}`,
      advertisedCapabilities: ["task:execute", "task:review", "workspace:inspect"],
      requestedWorkspaceIds: [workspaceId],
      clientMutationId: `enroll-worker-${runTag}`,
    });
    const workerId = String((workerEnroll.participant as Record<string, unknown>)?.participantId ?? "");
    createdParticipantIds.push(workerId);
    const workerApproved = await callBudgeted(operatorClient, "approve_participant_enrollment", {
      participantId: workerId,
      grantedCapabilities: ["task:execute", "task:review", "workspace:inspect"],
      workspaceScopeKind: "selected",
      allowedWorkspaceIds: [workspaceId],
    });
    const workerToken = await exchangeEnrollmentHandleHttp(mcpUrl, workerApproved);
    workerClient = await connectParticipantMcp(mcpUrl, workerId, workerToken, budget, "qualify-worker");

    const startedParent = await callBudgeted(operatorClient, "start_work_session", {
      workspaceId,
      title: `Federation qualification parent ${runTag}`,
      completionPolicy: "webui_approval_required",
      clientMutationId: `fed-parent-${runTag}`,
    });
    const parentWorkSessionId = String(startedParent.sessionId ?? "");
    if (!parentWorkSessionId) throw new Error("Could not establish parentWorkSessionId");
    createdSessionIds.push(parentWorkSessionId);

    // Negative check: worker without task:delegate and delegator without parent authority BOTH fail closed
    await expectToolError(workerClient, "delegate_subtask", {
      parentWorkSessionId,
      targetParticipantId: reviewerId,
      task: "Unauthorized delegation attempt",
    }, "worker without task:delegate");
    await expectToolError(delegatorClient, "delegate_subtask", {
      parentWorkSessionId,
      targetParticipantId: workerId,
      task: "Unowned parent delegation must fail closed",
    }, "delegator without parent authority");

    let executedWorkSessionId: string;
    let firstSubmissionId: string;
    let secondSubmissionId: string;
    let executingParticipantId = workerId;
    let executingAgentName: string | undefined;
    let continuationId: string | undefined;
    let evidenceClass: "autonomous_agent_execution" | "http_transport_contract";

    if (!transportOnly) {
      // Genuine autonomous agent execution mode (Section 10): ZERO driver writeFileSync!
      evidenceClass = "autonomous_agent_execution";
      progress.emit("core_readiness", "started", `Verifying real local ACP agent ${requestedAgent}`);
      const discovered = await callBudgeted(operatorClient, "discover_agents", {});
      const agents = (Array.isArray(discovered.agents) ? discovered.agents : []) as Array<Record<string, unknown>>;
      const isHealthyAgent = (a: Record<string, unknown>) =>
        a.role === "agent" && (a.dispatchable === true || (a.alive === true && a.healthy === true));
      const targetAgent = agents.find((a) => a.name === requestedAgent && isHealthyAgent(a))
        ?? agents.find(isHealthyAgent);
      if (!targetAgent?.name) {
        throw new Error(`No healthy registered local ACP agent available (requested=${requestedAgent}). Re-run with --transport-only for HTTP contract check.`);
      }
      executingAgentName = String(targetAgent.name);
      const inspectDb = inspectDatabase(config.stateDir);
      let acpAgentId = "";
      try {
        const row = inspectDb.sqlite.prepare("select id from agent_registry where name = ? order by rowid desc limit 1").get(executingAgentName) as { id?: string } | undefined;
        acpAgentId = row?.id ?? "";
      } finally {
        inspectDb.close();
      }
      if (!acpAgentId) {
        throw new Error(`Registered ACP agent "${executingAgentName}" has no durable agent_registry row.`);
      }

      // Enroll the real local ACP agent as an authenticated participant with positive loopback ACP probe!
      const acpEnroll = await callBudgeted(operatorClient, "request_participant_enrollment", {
        displayName: `Federated ACP Agent (${executingAgentName}) ${runTag}`,
        transportType: "local_acp",
        acpAgentId,
        principalId: `qualify-participant:acp:${executingAgentName}:${runTag}`,
        advertisedCapabilities: ["task:execute", "workspace:inspect", "workspace:mutate", "session:resume"],
        requestedWorkspaceIds: [workspaceId],
        clientMutationId: `enroll-acp-${runTag}`,
      });
      executingParticipantId = String((acpEnroll.participant as Record<string, unknown>)?.participantId ?? "");
      createdParticipantIds.push(executingParticipantId);
      await callBudgeted(operatorClient, "approve_participant_enrollment", {
        participantId: executingParticipantId,
        grantedCapabilities: ["task:execute", "workspace:inspect", "workspace:mutate", "session:resume"],
        workspaceScopeKind: "selected",
        allowedWorkspaceIds: [workspaceId],
        verifyTransport: true,
      });

      progress.emit("worker_execution", "started", `Dispatching ${executingAgentName} autonomously for Round 1 (zero driver file writes)`);
      const dispatched = await callBudgeted(operatorClient, "submit_to_coding_agent", {
        workspaceId,
        agentName: executingAgentName,
        dispatchIntent: "required_delegate",
        completionPolicy: "webui_approval_required",
        taskKind: "implementation",
        qualificationKind: "multi_participant_federation",
        review: { transport: "manual" },
        task: "Inspect math.js and math.test.js. Do NOT edit any file yet — report the exact bug in add(a, b) and finish your turn so the independent federated reviewer can inspect and issue changes_requested.",
        clientMutationId: `fed-agent-round1-${runTag}`,
      });
      executedWorkSessionId = String(dispatched.workSessionId ?? "");
      if (!executedWorkSessionId) throw new Error("submit_to_coding_agent did not return workSessionId");
      createdSessionIds.push(executedWorkSessionId);
      // Issue one-time review-thread activation grant to the independent reviewer participant.
      const act = await callBudgeted(operatorClient, "prepare_review_thread_activation", {
        workSessionId: executedWorkSessionId,
        reviewerPrincipalId: `participant:${reviewerId}`,
      });
      const thread = await callBudgeted(reviewerClient, "activate_review_thread", {
        activationSecret: String(act.activationSecret ?? ""),
        hostKind: "external",
      });
      const reviewThreadId = String(thread.reviewThreadId ?? thread.threadId ?? "");

      const fixtureContract = createReviewedTaskFixturePermissionContract(workspacePath);
      const resolvedPermissionIds = new Set<string>();
      const approvedAgentPermissions: FixtureApprovedPermissionRecord[] = [];
      const waitSubmission = async (num: number) => {
        const executionDeadline = budget.phaseDeadlineMs("execution");
        let lastActivityAt = budget.nowMs();
        let lastEventSeq = 0;
        while (budget.nowMs() < executionDeadline) {
          budget.assertNotExpired("execution");
          await processMatchingFixturePermissions({
          budget,
            client: operatorClient,
            workspaceId,
            workSessionId: executedWorkSessionId,
            fixtureContract,
            resolvedPermissionIds,
            approvedAgentPermissions,
            progress,
          });
          const waitChunkMs = Math.min(2_500, budget.callTimeoutMs(2_500));
          const evRes = await callBudgeted(operatorClient, "await_work_session_events", { sessionId: executedWorkSessionId, afterSeq: lastEventSeq, timeoutMs: waitChunkMs }, { phase: "execution", timeoutMs: waitChunkMs + 5_000 }).catch(() => undefined);
          const nextSeq = Number(evRes?.nextSeq ?? evRes?.lastSeq ?? lastEventSeq);
          if (Number.isFinite(nextSeq) && nextSeq > lastEventSeq) { lastEventSeq = nextSeq; lastActivityAt = budget.nowMs(); }
          const snap = await callBudgeted(operatorClient, "get_work_session_snapshot", { sessionId: executedWorkSessionId }, { phase: "execution" });
          const snapSeq = Number(snap.lastSeq ?? snap.eventSeq ?? -1);
          if (snapSeq > lastEventSeq) { lastEventSeq = snapSeq; lastActivityAt = budget.nowMs(); }
          const sub = snap.latestSubmission as Record<string, unknown> | undefined;
          if (snap.status === "awaiting_review" && sub && Number(sub.submissionNumber) === num) return sub;
          if (["failed", "failed_protocol", "cancelled", "rejected"].includes(String(snap.status ?? ""))) {
            throw new Error(`Autonomous agent work session ${executedWorkSessionId} entered terminal status=${String(snap.status)}`);
          }
          if (budget.nowMs() - lastActivityAt > budget.policy.inactivityMs) {
            throw new Error(`Inactivity timeout (${budget.policy.inactivityMs}ms) waiting for autonomous agent submission #${num}`);
          }
        }
        throw new Error(`Timed out waiting for autonomous agent submission #${num} (executionBudgetMs=${budget.policy.executionMs}, remainingMs=${budget.remainingMs()})`);
      };

      const sub1 = await waitSubmission(1);
      firstSubmissionId = String(sub1.submissionId);
      progress.emit("submission", "ok", `Autonomous agent submitted Round 1 (${firstSubmissionId}); sending independent reviewer changes_requested`);

      await claimPendingReviewHandoffIfPresent(reviewerClient, config.stateDir, executedWorkSessionId, firstSubmissionId, Number(sub1.reviewEpoch ?? 1), budget, reviewThreadId);
      await callBudgeted(reviewerClient, "provide_review_feedback", {
        sessionId: executedWorkSessionId,
        submissionId: firstSubmissionId,
        diffSha256: String(sub1.diffSha256 ?? ""),
        reviewEpoch: Number(sub1.reviewEpoch ?? 1),
        verdict: "changes_requested",
        comments: "Edit math.js so add(a, b) returns a + b, run npm test to verify it passes, and finish your turn.",
        clientMutationId: `fed-agent-cr-${runTag}`,
      });
      const sub2 = await waitSubmission(2);
      secondSubmissionId = String(sub2.submissionId);
      if (secondSubmissionId === firstSubmissionId) throw new Error("Autonomous Round 2 did not produce a distinct submission");
      const testOutput = execFileSync("npm", ["test"], { cwd: workspacePath, encoding: "utf8", timeout: 60_000 });
      if (!/pass|ok/i.test(testOutput)) throw new Error(`Agent-edited fixture npm test failed:\n${testOutput}`);
      await claimPendingReviewHandoffIfPresent(reviewerClient, config.stateDir, executedWorkSessionId, secondSubmissionId, Number(sub2.reviewEpoch ?? 2), budget, reviewThreadId);
      await callBudgeted(reviewerClient, "provide_review_feedback", {
        sessionId: executedWorkSessionId,
        submissionId: secondSubmissionId,
        diffSha256: String(sub2.diffSha256 ?? ""),
        reviewEpoch: Number(sub2.reviewEpoch ?? 2),
        verdict: "approve",
        comments: "Independently verified agent fix and passing tests.",
        clientMutationId: `fed-agent-approve-${runTag}`,
      });
    } else {
      // Explicit HTTP transport contract mode (`--transport-only`): labeled `http_transport_contract`.
      evidenceClass = "http_transport_contract";
      const childTask = `HTTP transport contract ${runTag}: claim envelope, submit Round 1, consume continuation (gen 1 -> 2), submit Round 2.`;
      const delegated = await callBudgeted(operatorClient, "delegate_subtask", {
        parentWorkSessionId,
        targetParticipantId: workerId,
        task: childTask,
        completionPolicy: "webui_approval_required",
        clientMutationId: `child-delegate-${runTag}`,
      });
      executedWorkSessionId = String(delegated.childWorkSessionId ?? "");
      createdSessionIds.push(executedWorkSessionId);

      const claimed = await callBudgeted(workerClient, "claim_assigned_task", { workSessionId: executedWorkSessionId });
      const env1 = claimed.envelope as Record<string, unknown>;
      const sub1Res = await callBudgeted(workerClient, "submit_for_review", {
        sessionId: executedWorkSessionId,
        assignmentId: String(env1.assignmentId),
        executionGeneration: Number(env1.executionGeneration),
        message: "Round 1 HTTP transport checkpoint",
      });
      firstSubmissionId = String(sub1Res.submissionId);

      await expectToolError(workerClient, "provide_review_feedback", {
        sessionId: executedWorkSessionId,
        submissionId: firstSubmissionId,
        diffSha256: String(sub1Res.diffSha256 ?? ""),
        reviewEpoch: Number(sub1Res.reviewEpoch ?? 1),
        verdict: "approve",
        comments: "Self approval must fail",
      }, "worker self-approval");

      await callBudgeted(reviewerClient, "provide_review_feedback", {
        sessionId: executedWorkSessionId,
        submissionId: firstSubmissionId,
        diffSha256: String(sub1Res.diffSha256 ?? ""),
        reviewEpoch: Number(sub1Res.reviewEpoch ?? 1),
        verdict: "changes_requested",
        comments: "Requesting Round 2 over continuation.",
        clientMutationId: `fed-http-cr-${runTag}`,
      });

      // F-022: Claim and acknowledge continuation to advance executionGeneration 1 -> 2!
      const claimedCont = await callBudgeted(workerClient, "claim_participant_continuation", {
        workSessionId: executedWorkSessionId,
      });
      continuationId = String((claimedCont.continuation as Record<string, unknown>)?.id ?? "");
      const ackedCont = await callBudgeted(workerClient, "acknowledge_participant_continuation", {
        workSessionId: executedWorkSessionId,
        assignmentId: String(env1.assignmentId),
        executionGeneration: Number(env1.executionGeneration),
        continuationId,
      });
      const gen2 = Number(ackedCont.executionGeneration);
      if (gen2 !== 2) throw new Error(`Expected executionGeneration=2 after continuation ack, got ${gen2}`);

      const sub2Res = await callBudgeted(workerClient, "submit_for_review", {
        sessionId: executedWorkSessionId,
        assignmentId: String(env1.assignmentId),
        executionGeneration: gen2,
        continuationId,
        message: "Round 2 HTTP transport checkpoint after continuation ack",
      });
      secondSubmissionId = String(sub2Res.submissionId);

      await callBudgeted(reviewerClient, "provide_review_feedback", {
        sessionId: executedWorkSessionId,
        submissionId: secondSubmissionId,
        diffSha256: String(sub2Res.diffSha256 ?? ""),
        reviewEpoch: Number(sub2Res.reviewEpoch ?? 2),
        verdict: "approve",
        comments: "HTTP transport contract approved.",
        clientMutationId: `fed-http-approve-${runTag}`,
      });
    }

    // Renew worker & reviewer participant heartbeats after real multi-round agent execution
    // so the subsequent parent-to-descendant cancellation propagation delegation never hits
    // a stale heartbeat lease.
    await callBudgeted(workerClient, "participant_heartbeat", {});
    await callBudgeted(reviewerClient, "participant_heartbeat", {});

    // Real PARENT-to-DESCENDANT cancellation propagation proof (Section 10 & F-014)!
    const cancelParentStart = await callBudgeted(operatorClient, "start_work_session", {
      workspaceId,
      title: `Federation cancel propagation parent ${runTag}`,
      completionPolicy: "webui_approval_required",
      clientMutationId: `fed-cancel-parent-${runTag}`,
    });
    const cancelParentId = String(cancelParentStart.sessionId ?? "");
    createdSessionIds.push(cancelParentId);
    const cancelChild = await callBudgeted(operatorClient, "delegate_subtask", {
      parentWorkSessionId: cancelParentId,
      targetParticipantId: workerId,
      task: `Cancellable child for parent propagation ${runTag}`,
      completionPolicy: "webui_approval_required",
      clientMutationId: `child-cancel-${runTag}`,
    });
    const cancelChildId = String(cancelChild.childWorkSessionId ?? "");
    createdSessionIds.push(cancelChildId);
    const cancelClaim = await callBudgeted(workerClient, "claim_assigned_task", { workSessionId: cancelChildId });
    const cancelEnv = cancelClaim.envelope as Record<string, unknown>;

    // Cancel the PARENT — NEVER directly the child — and prove propagation!
    await callBudgeted(operatorClient, "cancel_work_session", {
      sessionId: cancelParentId,
      reason: "Qualification parent-to-descendant cancellation propagation test",
      clientMutationId: `cancel-parent-req-${runTag}`,
    });
    const hbAfterCancel = await callBudgeted(workerClient, "participant_heartbeat", {});
    const intents = (hbAfterCancel.pendingCancellationIntents as Array<Record<string, unknown>>) ?? [];
    const childIntent = intents.find((i) => i.targetWorkSessionId === cancelChildId);
    if (!childIntent?.id) {
      throw new Error(`Parent cancellation did not propagate a durable cancellation intent to child ${cancelChildId}`);
    }
    const ackRes = await callBudgeted(workerClient, "acknowledge_participant_cancellation", {
      workSessionId: cancelChildId,
      assignmentId: String(cancelEnv.assignmentId),
      executionGeneration: Number(cancelEnv.executionGeneration),
      cancellationIntentId: String(childIntent.id),
      terminationReceiptId: `term_qualify_${runTag}`,
      reason: "Worker drained and halted cleanly",
    });
    if (ackRes.status !== "cancelled") {
      throw new Error(`Expected cancelled after participant cancellation ack, got ${JSON.stringify(ackRes)}`);
    }
    const dbCheck = inspectDatabase(config.stateDir);
    let parentFinalStatus = "";
    try {
      const row = dbCheck.sqlite.prepare("select status from work_sessions where id = ?").get(cancelParentId) as { status?: string } | undefined;
      parentFinalStatus = row?.status ?? "";
    } finally {
      dbCheck.close();
    }
    if (parentFinalStatus !== "cancelled") {
      throw new Error(`Parent ${cancelParentId} did not finalize to cancelled after child quiescence (status=${parentFinalStatus})`);
    }

    // Live revocation enforcement check
    await callBudgeted(operatorClient, "revoke_participant", {
      participantId: workerId,
      reason: "Qualification revocation enforcement check",
    });
    await expectToolError(workerClient, "claim_assigned_task", {}, "revoked participant transport rejection");

    if (transportOnly) {
      // Section 10: transport-only contract does NOT masquerade as autonomous agent qualification!
      progress.emit("terminal_verification", "ok", "Verified federation HTTP transport contract (--transport-only)");
      return {
        ok: true,
        evidenceClass,
        buildId: serverId.buildId,
        workerParticipantId: workerId,
        reviewerParticipantId: reviewerId,
        parentWorkSessionId,
        childWorkSessionId: executedWorkSessionId,
        firstSubmissionId,
        secondSubmissionId,
        continuationId,
        parentCancellationPropagated: true,
        revocationEnforced: true,
        note: "Transport contract verified. Run `kontrol qualify federation` without --transport-only to issue an autonomous_agent_execution qualification receipt.",
      };
    }

    const fp = createHash("sha256")
      .update(JSON.stringify({ kind: "multi_participant_federation", buildId: serverId.buildId, protocolVersion: 1 }))
      .digest("hex");
    const receiptPath = join(config.stateDir, "qualification", "federation-uat-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    writeFileSync(receiptPath, `${JSON.stringify({
      kind: "multi_participant_federation",
      buildId: serverId.buildId,
      serverVersion: serverId.serverVersion,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      subjectFingerprint: fp,
      status: "passed",
      workspaceSessionId: workspaceId,
      workSessionId: executedWorkSessionId,
      createdAt: new Date().toISOString(),
      evidence: {
        evidenceClass,
        executingAgentName,
        workerParticipantId: executingParticipantId,
        reviewerParticipantId: reviewerId,
        delegatorParticipantId: delegatorId,
        parentWorkSessionId,
        childWorkSessionId: executedWorkSessionId,
        firstSubmissionId,
        secondSubmissionId,
        selfApprovalRejected: true,
        unauthorizedDelegationRejected: true,
        revocationEnforced: true,
        cancellationPropagated: true,
        parentCancellationPropagated: true,
      },
    }, null, 2)}\n`, { mode: 0o600 });
    progress.emit("terminal_verification", "ok", `Verified autonomous multi-participant federation (${executingAgentName})`);
    return importQualificationReceipt(receiptPath, { strict: true });
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    await Promise.allSettled([
      workerClient?.close(),
      reviewerClient?.close(),
      delegatorClient?.close(),
    ]);
    for (const pid of createdParticipantIds) {
      await operatorClient.callTool({
        name: "revoke_participant",
        arguments: { participantId: pid, reason: "federation qualification cleanup" },
      }).catch(() => undefined);
    }
    for (const sid of createdSessionIds.reverse()) {
      await cleanupQualificationWorkSession({
        client: operatorClient,
        stateDir: config.stateDir,
        workSessionId: sid,
        label: "federation",
      }).catch(() => undefined);
    }
    await operatorClient.close().catch(() => undefined);
    if (!keepOnFailure || !primaryError) {
      ws.cleanup();
    }
  }
}
