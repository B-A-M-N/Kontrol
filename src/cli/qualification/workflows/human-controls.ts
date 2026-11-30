/**
 * Live `kontrol qualify human-controls` workflow.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { openDatabase } from "../../../db/client.js";
import { callMcpTool, connectReviewerMcp, fetchLiveServerIdentity, flagValue, sleep, createBudgetedMcpCaller } from "../context.js";
import { importQualificationReceipt } from "../receipt-import.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy } from "../deadline-policy.js";

export async function runQualifyHumanControls(args: string[]): Promise<Record<string, unknown>> {
  const budget = createQualificationRunBudget(resolveQualificationDeadlinePolicy(args));
  const callBudgeted = createBudgetedMcpCaller(budget);
  const workspacePath = resolve(flagValue(args, "--workspace") ?? process.env.KONTROL_UAT_WORKSPACE ?? process.cwd());
  const timeoutMs = Number(flagValue(args, "--timeout-ms") ?? 300_000);
  const { client, config } = await connectReviewerMcp(budget);

  try {
    const opened = await callBudgeted(client, "open_workspace", { path: workspacePath });
    const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId ?? "");
    if (!workspaceId) throw new Error("open_workspace returned no workspaceId");
    const serverId = await fetchLiveServerIdentity(client, budget, workspaceId);

    const listedTools = await client.listTools();
    const bashDescriptor = listedTools.tools.find((t) => t.name === "bash") as { _meta?: Record<string, unknown> } | undefined;
    const approvalCenterDescriptor = listedTools.tools.find((t) => t.name === "open_approval_center") as { _meta?: Record<string, unknown> } | undefined;
    const bashUi = bashDescriptor?._meta?.ui as { resourceUri?: string; visibility?: string[] } | undefined;
    const approvalCenterUi = approvalCenterDescriptor?._meta?.ui as { resourceUri?: string } | undefined;
    const bashOutputTemplate = bashDescriptor?._meta?.["openai/outputTemplate"];
    const bashRendererMode = bashDescriptor?._meta?.["kontrol/rendererMode"];
    if (
      !bashUi?.resourceUri
      || !bashUi.resourceUri.startsWith("ui://kontrol/workspace-app-")
      || bashOutputTemplate !== bashUi.resourceUri
      || bashRendererMode !== "conditional_approval"
      || (approvalCenterUi?.resourceUri && bashUi.resourceUri !== approvalCenterUi.resourceUri)
    ) {
      throw new Error(
        `Gate 1 failed: bash tool descriptor does not advertise canonical conditional-approval Workspace App metadata. Got _meta=${JSON.stringify(bashDescriptor?._meta)}`,
      );
    }
    const conditionalApprovalRenderer = {
      bashResourceUri: bashUi.resourceUri,
      openAiOutputTemplate: bashOutputTemplate,
      rendererMode: bashRendererMode,
      matchesCanonicalWorkspaceApp: !approvalCenterUi?.resourceUri || bashUi.resourceUri === approvalCenterUi.resourceUri,
    };

    const runPhase = async (phase: "approveOnce" | "deny", expectedEffect: "approve" | "deny") => {
      const marker = `kontrol-human-control-${phase}-${Date.now()}`;
      const command = `printf '%s\\n' '${marker}'`;
      const requested = await callBudgeted(client, "bash", {
        workspaceId,
        command,
      }).catch((err) => ({ status: "error", error: String(err) })) as Record<string, unknown>;

      const approvalId = typeof requested.approvalId === "string" ? requested.approvalId : undefined;
      if (!approvalId) {
        throw new Error(
          `Phase ${phase} did not trigger a pending policy approval (policy must be in 'ask' mode for qualification). Got: ${JSON.stringify(requested)}`,
        );
      }
      console.error(`[qualify:human-controls] Phase "${phase}": approval ${approvalId} is pending. Please ${expectedEffect === "approve" ? "click 'Approve Once'" : "click 'Deny'"} in the real ChatGPT Workspace App. If no card appears, the same durable approval ${approvalId} is decidable through the owner-only local fallback (GET /api/owner/approvals, POST /api/owner/approvals/decision with owner authentication) — but a decision made through the MCP-app surface is required for this qualification's presentation evidence.`);

      const deadline = Date.now() + timeoutMs;
      let sawDeliveryPending = false;
      let sawPresented = false;
      let sawAcknowledged = false;
      let resolved = false;

      while (Date.now() < deadline) {
        const pending = await callBudgeted(client, "list_pending_approvals", { workspaceId });
        const list = (pending.approvals as Array<Record<string, unknown>> | undefined) ?? [];
        const match = list.find((a) => a.approvalId === approvalId || a.id === approvalId);
        if (match) {
          const pState = (match.presentation as Record<string, unknown> | undefined)?.state;
          if (pState === "delivery_pending") sawDeliveryPending = true;
          if (pState === "presented") sawPresented = true;
          if (pState === "acknowledged") sawAcknowledged = true;
        } else {
          resolved = true;
          break;
        }
        await sleep(1_500);
      }
      if (!resolved) throw new Error(`Timed out waiting for human decision on ${approvalId} (${phase})`);

      let operationConsequenceVerified = false;
      const retryRaw = await client.callTool({
        name: "bash",
        arguments: { workspaceId, command, approvalResumeId: approvalId },
      });
      const retryText = ((retryRaw as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join("\n");
      const retryStructured = (retryRaw as { structuredContent?: Record<string, unknown> }).structuredContent;
      if (expectedEffect === "approve") {
        if ((retryRaw as { isError?: boolean }).isError || !retryText.includes(marker)) {
          throw new Error(`Approved operation ${approvalId} did not execute its expected marker on retry: ${retryText.slice(0, 300)}`);
        }
        operationConsequenceVerified = true;
      } else {
        const wasDenied = Boolean((retryRaw as { isError?: boolean }).isError)
          || retryStructured?.status === "policy_denied"
          || /denied/i.test(retryText);
        if (!wasDenied || retryText.includes(marker)) {
          throw new Error(`Denied operation ${approvalId} was not blocked on retry: ${retryText.slice(0, 300)}`);
        }
        operationConsequenceVerified = true;
      }

      const db = openDatabase(config.stateDir);
      try {
        const row = db.sqlite.prepare(`
          select ar.status, ar.resolution_json,
                 ap.state as presentation_state,
                 ap.delivery_requested_at, ap.presented_at, ap.acknowledged_at, ap.decision_committed_at,
                 ap.reviewer_context_id, ap.delivery_correlation_id, ap.presentation_correlation_id
            from approval_requests ar
            left join approval_presentations ap on ap.approval_id = ar.id
           where ar.id = ?
        `).get(approvalId) as Record<string, unknown> | undefined;
        const resolution = typeof row?.resolution_json === "string" ? JSON.parse(row.resolution_json) as Record<string, unknown> : {};
        if (resolution.webuiAutomation === true || resolution.authSource === "webui_reviewer_token") {
          throw new Error(`Rejected non-human approval authority on ${approvalId}: webuiAutomation/webui_reviewer_token is forbidden for human-control qualification.`);
        }
        if (expectedEffect === "approve" && row?.status !== "approved") {
          throw new Error(`Expected approval ${approvalId} to be approved, got ${String(row?.status ?? "missing")}`);
        }
        if (expectedEffect === "deny" && row?.status !== "denied") {
          throw new Error(`Expected approval ${approvalId} to be denied, got ${String(row?.status ?? "missing")}`);
        }
        const effectiveSawPresented = sawPresented || Boolean(row?.presented_at);
        const effectiveSawAcknowledged = sawAcknowledged || Boolean(row?.acknowledged_at);
        const committedAt = typeof row?.decision_committed_at === "string" && row.decision_committed_at.trim().length > 0
          ? row.decision_committed_at
          : undefined;
        if (!effectiveSawPresented || !effectiveSawAcknowledged || !committedAt) {
          throw new Error(
            `Phase ${phase} did not prove real Workspace App presentation lifecycle for ${approvalId} `
            + `(sawPresented=${effectiveSawPresented}, sawAcknowledged=${effectiveSawAcknowledged}, decisionCommittedAt=${String(committedAt ?? "missing")}).`,
          );
        }
        return {
          approvalId,
          status: row?.status,
          presentationState: row?.presentation_state,
          sawDeliveryPending: sawDeliveryPending || Boolean(row?.delivery_requested_at),
          sawPresented: effectiveSawPresented,
          sawAcknowledged: effectiveSawAcknowledged,
          decisionCommittedAt: committedAt,
          deliveryCorrelationId: row?.delivery_correlation_id ?? undefined,
          presentationCorrelationId: row?.presentation_correlation_id ?? undefined,
          reviewerContextId: row?.reviewer_context_id ?? undefined,
          selectedOption: resolution.decision ?? resolution.optionId,
          authSource: resolution.authSource ?? "human_reviewer",
          webuiAutomation: false,
          operationConsequenceVerified,
        };
      } finally {
        db.close();
      }
    };

    const approveOnce = await runPhase("approveOnce", "approve");
    const deny = await runPhase("deny", "deny");

    const receiptPath = join(config.stateDir, "qualification", "workspace-app-human-control-receipt.json");
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    const payload = {
      kind: "workspace_app_human_control" as const,
      buildId: serverId.buildId,
      serverVersion: serverId.serverVersion,
      toolSurfaceVersion: serverId.toolSurfaceVersion,
      subjectFingerprint: serverId.approvalSubjectFingerprint,
      status: "passed" as const,
      workspaceSessionId: workspaceId,
      browserAuthRevision: typeof serverId.webuiSubject.browserAuthRevision === "string"
        ? serverId.webuiSubject.browserAuthRevision
        : undefined,
      evidence: {
        workspaceAppBuildId: serverId.workspaceAppBuildId,
        conditionalApprovalRenderer,
        approveOnce,
        deny,
        webuiAutomation: false,
      },
    };
    writeFileSync(receiptPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    return importQualificationReceipt(receiptPath, { strict: true });
  } finally {
    await client.close().catch(() => undefined);
  }
}
