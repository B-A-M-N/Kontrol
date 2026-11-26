/**
 * Protocol-specific disposable fixture construction for WebUI qualification
 * (extracted from `src/bridge/qualification-tools.ts`, R-002).
 */
import { createHash, randomUUID } from "node:crypto";
import type { BridgeConfig } from "../../bridge/context.js";
import type { WebUiQualificationProtocol } from "./types.js";

export async function enqueueProtocolFixtureMessage(
  config: BridgeConfig,
  input: {
    protocol: WebUiQualificationProtocol;
    workspaceId: string;
    workSessionId: string;
    threadId: string;
    provider: string;
    profileId: string;
  },
): Promise<{ ok: true; message: { id: string; revision: number } } | { ok: false; error: string }> {
  const { protocol, workspaceId, workSessionId, threadId, provider, profileId } = input;
  if (!config.reviewThreads) {
    return { ok: false, error: "Review thread store unavailable." };
  }

  let queuedMessage: { id: string; revision: number } | undefined;

  if (protocol === "kontrol.webui-agent-message.v1") {
    if (!config.agentMessages) return { ok: false, error: "Agent message store unavailable." };
    const msg = config.agentMessages.post({
      workSessionId,
      kind: "clarification_request",
      title: "WebUI qualification ping",
      body: "Qualification turn: please call resolve_agent_message with a short acknowledgement.",
      author: "qualification-fixture",
    });
    queuedMessage = config.reviewThreads.queueAgentMessage({
      threadId,
      agentMessageId: msg.id,
      kind: "clarification_request",
      title: msg.title,
      body: msg.body,
    });
  } else if (protocol === "kontrol.webui-supervisor-decision.v1") {
    if (!config.modelDecisions || !config.missionLedger || !config.supervisorRuns) {
      return { ok: false, error: "Supervisor mission/decision stores unavailable." };
    }
    const mission = config.missionLedger.createMission({
      workSessionId,
      workspaceSessionId: workspaceId,
      objective: "WebUI supervisor decision qualification turn.",
      acceptanceCriteria: [{
        description: "Settle WebUI supervisor qualification turn through authenticated submit_supervisor_decision.",
        verificationType: "manual_review",
      }],
    });
    const supRun = config.supervisorRuns.create({
      missionId: mission.id,
      workSessionId,
      workspaceSessionId: workspaceId,
      decisionMode: "webui_guarded",
      maxCycles: 1,
    });
    const sub = config.workSessions.submitForReview({
      workSessionId,
      diff: "",
      message: "WebUI supervisor qualification fixture",
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"0".repeat(64)}`,
    });
    const evalRun = config.supervisorRuns.transition({
      id: supRun.id,
      expectedStatus: supRun.status,
      expectedRevision: supRun.revision,
      nextStatus: "evaluation_pending",
      lastSubmissionId: sub.id,
    }) ?? supRun;
    const canonicalInput = JSON.stringify({
      qualificationFixture: true,
      workSessionId,
      workspaceSessionId: workspaceId,
      missionId: mission.id,
      submissionId: sub.id,
      objective: "WebUI supervisor decision qualification turn.",
    });
    const inputSha256 = createHash("sha256").update(canonicalInput, "utf8").digest("hex");
    const decision = config.modelDecisions.createOrGet({
      supervisorRunId: evalRun.id,
      workSessionId,
      missionId: mission.id,
      supervisorRevision: evalRun.revision,
      cycleNumber: 1,
      submissionId: sub.id,
      reviewEpoch: sub.reviewEpoch,
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"0".repeat(64)}`,
      diffSha256: sub.diffSha256 ?? inputSha256,
      decisionMode: "webui_guarded",
      provider: `${provider}-webui`,
      endpointIdentity: profileId,
      model: "webui-default",
      promptSchemaVersion: "kontrol.webui-supervisor-decision.v1",
      inputSha256,
      canonicalInputJson: canonicalInput,
      logicalRequestKey: `qual:${workSessionId}:${evalRun.revision}`,
      inspectionComplete: true,
      inputTruncated: false,
    });
    queuedMessage = config.reviewThreads.queueSupervisorDecision({
      threadId,
      decisionId: decision.id,
      payload: {
        decisionId: decision.id,
        workSessionId,
        submissionId: sub.id,
        reviewEpoch: sub.reviewEpoch,
        inputSha256,
        supervisorRevision: evalRun.revision,
        inspectionComplete: true,
        inputTruncated: false,
      },
    });
  } else if (protocol === "kontrol.human-approval-notice.v1") {
    const noticeApprovalId = `qual_approval_${randomUUID()}`;
    queuedMessage = config.reviewThreads.queueHumanApprovalNotice({
      threadId,
      approvalId: noticeApprovalId,
      workspaceSessionId: workspaceId,
      workSessionId,
      title: "WebUI qualification human approval notice (carries zero approval authority)",
      createdAt: new Date().toISOString(),
    });
  } else {
    const submitted = await config.reviewWorkflow.submitForReview({
      workSessionId,
      diff: "",
      message: "WebUI qualification review prompt fixture",
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"0".repeat(64)}`,
      invocationOrigin: "client",
    });
    const messages = config.reviewThreads.listMessages(threadId);
    queuedMessage = messages.find((m) => m.handoffId === submitted.handoffId) ?? messages[0];
  }

  if (!queuedMessage) {
    return { ok: false, error: `Failed to enqueue durable WebUI turn for ${protocol}.` };
  }
  return { ok: true, message: queuedMessage };
}
