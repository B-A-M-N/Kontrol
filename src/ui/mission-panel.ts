/**
 * Supervised-mission surfaces: the mission packet panel, its correction
 * form, and the pure activity-event label formatter. Extracted verbatim
 * from ui/workspace-app.tsx (P1.4); mutable app state is reached through
 * the same explicit host binding pattern as review-feedback.ts.
 */
import { element, stableDomId } from "./ui-dom.js";
import { humanizeStatus } from "./ui-format.js";
import type {
  AgentActivityEvent,
  MissionPacketView,
  WorkSessionViewState,
} from "./session-view-types.js";
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { getStructuredContent } from "./server-tool-call.js";

export interface MissionHost {
  scheduleRender(): void;
  newClientMutationId(): string;
  getApp(): App | null;
  callServerToolChecked(request: { name: string; arguments: Record<string, unknown> }): Promise<CallToolResult>;
  refreshMission(view: WorkSessionViewState): Promise<void>;
  hydrateWorkSessionSnapshot?(view: WorkSessionViewState): Promise<void>;
  uiMutationsAllowed?(): boolean;
}

let host: MissionHost;
export function setMissionHost(next: MissionHost): void {
  host = next;
}

const MAX_REPORT_DISPLAY_BYTES = 2 * 1024 * 1024;
const utf8Encoder = new TextEncoder();

async function sha256Hex(text: string): Promise<string | undefined> {
  try {
    if (globalThis.crypto?.subtle) {
      const digest = await globalThis.crypto.subtle.digest("SHA-256", utf8Encoder.encode(text));
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    }
  } catch { /* fallback to byte-length validation */ }
  return undefined;
}

export function renderAuditCoveragePanel(view: WorkSessionViewState): HTMLElement {
  const audit = view.auditCompleteness!;
  const panel = element("section", { className: "approval-card" });
  panel.append(element("div", { className: "approval-title", text: `Audit coverage · ${humanizeStatus(audit.auditLifecycleState)}` }));
  const reqCount = audit.coverage.requiredComponents.length;
  const doneCount = audit.coverage.inspectedComponents.length;
  const blockedCount = audit.coverage.blockedComponents.length;
  const outstanding = audit.missingComponents;
  panel.append(element("div", {
    className: "approval-detail",
    text: `Required areas (${reqCount}): ${audit.coverage.requiredComponents.join(", ") || "none"} · Completed (${doneCount}): ${audit.coverage.inspectedComponents.join(", ") || "none"}`,
  }));
  panel.append(element("div", {
    className: "approval-detail",
    text: `Outstanding (${outstanding.length}): ${outstanding.join(", ") || "none"} · Evidence refs: ${audit.evidenceReferences.length}${audit.reportDeliveryState ? ` · Report: ${humanizeStatus(audit.reportDeliveryState)}` : ""}`,
  }));
  if (blockedCount > 0) {
    panel.append(element("div", {
      className: "feedback-error",
      text: `Blocked areas: ${audit.coverage.blockedComponents.map((b) => `${b.component} (${b.reason})`).join("; ")}`,
    }));
  }
  panel.append(element("div", {
    className: audit.completionEligible ? "approval-detail" : "feedback-error",
    text: audit.completionEligible
      ? "Completion eligibility: eligible for reviewer approval."
      : `Completion eligibility: blocked (${audit.blockingReasons.join(", ") || "requirements outstanding"}).`,
  }));

  const targetKey = view.runId
    ? `acp_run:${view.workSessionId}:${view.runId}`
    : `direct_audit:${view.workSessionId}:${view.activeSubmissionId ?? "current"}`;
  const existingReport = view.auditReport?.targetKey === targetKey ? view.auditReport : undefined;
  const canLoadAcpReport = Boolean(view.runId);
  const canLoadDirectReport = Boolean(
    !view.runId
    && view.workSessionId
    && !audit.auditLifecycleState.startsWith("implementation_report_")
    && (reqCount > 0 || audit.auditLifecycleState === "audit_complete"),
  );
  const reportContainer = element("div", { className: "audit-report-viewer" });

  const renderReportBody = () => {
    reportContainer.replaceChildren();
    const state = view.auditReport?.targetKey === targetKey ? view.auditReport : undefined;
    if (!state) return;
    if (state.status === "loading") {
      reportContainer.append(element("div", { className: "approval-detail", text: "Loading full report…" }));
      return;
    }
    if (state.status === "error") {
      reportContainer.append(element("div", { className: "feedback-error", text: state.error ?? "Failed to load report." }));
      return;
    }
    if (state.status === "loaded" && typeof state.text === "string") {
      const metaParts = [
        state.totalBytes !== undefined ? `${state.totalBytes} bytes` : undefined,
        state.contentSha256 ? `sha256 ${state.contentSha256.slice(0, 12)}` : undefined,
        state.storageTruncated ? `storage truncated (original ${state.originalBytes ?? "?"} bytes)` : undefined,
        state.acknowledged ? "acknowledged" : undefined,
      ].filter(Boolean).join(" · ");
      if (metaParts) {
        reportContainer.append(element("div", { className: "approval-detail", text: `Report loaded · ${metaParts}` }));
      }
      const pre = element("pre", { className: "audit-report-text", text: state.text });
      reportContainer.append(pre);
      if (
        state.sourceKind === "acp_run"
        && state.runId
        && state.contentSha256
        && !state.storageTruncated
        && !state.acknowledged
      ) {
        const ackBtn = element("button", {
          className: "feedback-btn approve",
          type: "button",
          text: state.acknowledging ? "Acknowledging…" : "Acknowledge receipt",
        });
        if (state.acknowledging) ackBtn.setAttribute("disabled", "true");
        ackBtn.addEventListener("click", () => {
          if (!host?.getApp() || !state.runId || !state.contentSha256) return;
          if (view.auditReport?.targetKey !== targetKey || view.auditReport.loadGeneration !== state.loadGeneration) return;
          state.acknowledging = true;
          renderReportBody();
          void (async () => {
            await host.callServerToolChecked({
              name: "acknowledge_acp_run_output",
              arguments: { runId: state.runId, contentSha256: state.contentSha256 },
            });
            if (view.auditReport?.targetKey === targetKey && view.auditReport.loadGeneration === state.loadGeneration) {
              view.auditReport.acknowledged = true;
              view.auditReport.acknowledging = false;
            }
            if (host.hydrateWorkSessionSnapshot) {
              await host.hydrateWorkSessionSnapshot(view);
            }
            if (view.mission) {
              await host.refreshMission(view);
            }
            renderReportBody();
            host.scheduleRender();
          })().catch((error) => {
            if (view.auditReport?.targetKey === targetKey && view.auditReport.loadGeneration === state.loadGeneration) {
              view.auditReport.acknowledging = false;
            }
            view.notice = { tone: "error", message: `Report acknowledgement failed: ${error instanceof Error ? error.message : String(error)}` };
            renderReportBody();
            host.scheduleRender();
          });
        });
        reportContainer.append(ackBtn);
      }
    }
  };

  if (canLoadAcpReport || canLoadDirectReport) {
    const loadLabel = existingReport?.status === "loaded"
      ? "Reload report"
      : audit.reportDeliveryState === "report_delivered" && !audit.blockingReasons.includes("report_not_acknowledged")
        ? "View report"
        : "Load full report";
    const loadBtn = element("button", { className: "feedback-btn changes", type: "button", text: loadLabel });
    loadBtn.addEventListener("click", () => {
      if (!host?.getApp()) return;
      const generation = (view.auditReport?.loadGeneration ?? 0) + 1;
      const targetRunId = view.runId;
      view.auditReport = {
        targetKey,
        sourceKind: targetRunId ? "acp_run" : "direct_audit",
        runId: targetRunId,
        submissionId: view.activeSubmissionId,
        loadGeneration: generation,
        status: "loading",
      };
      loadBtn.setAttribute("disabled", "true");
      renderReportBody();
      host.scheduleRender();

      void (async () => {
        if (targetRunId) {
          let offset = 0;
          let pinnedSha = "";
          let pinnedTotalBytes: number | undefined;
          let reconstructedBytes = 0;
          let storageTruncated = false;
          let originalBytes: number | undefined;
          let pageReportAcknowledged: boolean | undefined;
          let reachedLastPage = false;
          const chunks: string[] = [];

          for (let pageCount = 0; pageCount < 256; pageCount++) {
            if (view.runId !== targetRunId || view.auditReport?.loadGeneration !== generation) {
              throw new Error("Active run or selection changed during report retrieval; aborted stale load.");
            }
            const res = await host.callServerToolChecked({
              name: "get_acp_run_output",
              arguments: { runId: targetRunId, offset, limit: 65536 },
            });
            if (view.runId !== targetRunId || view.auditReport?.loadGeneration !== generation) {
              throw new Error("Active run or selection changed during report retrieval; aborted stale load.");
            }
            const page = res.structuredContent as {
              runId?: string;
              text?: string;
              effectiveOffset?: number;
              totalBytes?: number;
              returnedBytes?: number;
              nextOffset?: number;
              contentSha256?: string;
              reportDeliveryState?: string;
              reportAcknowledged?: boolean;
              storageTruncated?: boolean;
              originalBytes?: number;
            } | undefined;
            if (!page?.contentSha256) throw new Error("ACP output page returned no contentSha256.");
            if (page.runId && page.runId !== targetRunId) {
              throw new Error(`ACP output page runId mismatch (${page.runId} != ${targetRunId}).`);
            }
            if (page.storageTruncated) {
              storageTruncated = true;
              originalBytes = page.originalBytes;
            }
            if (typeof page.reportAcknowledged === "boolean") {
              pageReportAcknowledged = page.reportAcknowledged;
            }
            if (!pinnedSha) {
              pinnedSha = page.contentSha256;
              pinnedTotalBytes = page.totalBytes;
            } else {
              if (page.contentSha256 !== pinnedSha) {
                throw new Error("Report digest changed during pagination; aborting load and suppressing acknowledgement.");
              }
              if (pinnedTotalBytes !== undefined && page.totalBytes !== undefined && page.totalBytes !== pinnedTotalBytes) {
                throw new Error("Report byte length changed during pagination; aborting load.");
              }
            }
            const chunkText = typeof page.text === "string" ? page.text : "";
            const chunkBytes = utf8Encoder.encode(chunkText).byteLength;
            if (page.returnedBytes !== undefined && chunkBytes !== page.returnedBytes) {
              throw new Error(`Report page byte count mismatch (${chunkBytes} != ${page.returnedBytes}).`);
            }
            reconstructedBytes += chunkBytes;
            if (reconstructedBytes > MAX_REPORT_DISPLAY_BYTES) {
              throw new Error("Report exceeded client display buffer limit.");
            }
            chunks.push(chunkText);
            if (page.nextOffset === undefined) {
              reachedLastPage = true;
              break;
            }
            if (page.nextOffset <= offset) throw new Error("ACP output pagination did not advance offset.");
            offset = page.nextOffset;
          }

          if (!reachedLastPage) {
            throw new Error("Report pagination exhausted page limit before reaching end of report.");
          }
          if (pinnedTotalBytes !== undefined && reconstructedBytes !== pinnedTotalBytes) {
            throw new Error(`Reconstructed report byte length (${reconstructedBytes}) does not match expected total (${pinnedTotalBytes}).`);
          }
          const fullText = chunks.join("");
          const computedSha = await sha256Hex(fullText);
          if (computedSha && computedSha !== pinnedSha) {
            throw new Error("Reconstructed report SHA-256 digest does not match pinned server digest.");
          }
          if (view.runId !== targetRunId || view.auditReport?.loadGeneration !== generation) {
            throw new Error("Active run changed before report render; discarded stale payload.");
          }
          view.auditReport = {
            targetKey,
            sourceKind: "acp_run",
            runId: targetRunId,
            loadGeneration: generation,
            status: "loaded",
            text: fullText,
            contentSha256: pinnedSha,
            totalBytes: reconstructedBytes,
            storageTruncated,
            originalBytes,
            acknowledged: Boolean(
              !storageTruncated
              && (pageReportAcknowledged === true
                || (pageReportAcknowledged === undefined
                  && audit.reportDeliveryState === "report_delivered"
                  && !audit.blockingReasons.includes("report_not_acknowledged"))),
            ),
          };
          loadBtn.removeAttribute("disabled");
          renderReportBody();
          host.scheduleRender();
          return;
        }

        // Direct audit report (no ACP worker run): load via get_direct_audit_contract.
        const res = await host.callServerToolChecked({
          name: "get_direct_audit_contract",
          arguments: { sessionId: view.workSessionId },
        });
        if (view.auditReport?.loadGeneration !== generation) return;
        const textContent = (res.content ?? [])
          .filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
          .map((c) => c.text)
          .join("\n");
        const sc = res.structuredContent as { reportSummary?: string; reportSha256?: string } | undefined;
        view.auditReport = {
          targetKey,
          sourceKind: "direct_audit",
          submissionId: view.activeSubmissionId,
          loadGeneration: generation,
          status: "loaded",
          text: textContent || sc?.reportSummary || "No direct audit report recorded yet.",
          contentSha256: sc?.reportSha256,
          totalBytes: utf8Encoder.encode(textContent || sc?.reportSummary || "").byteLength,
          acknowledged: Boolean(sc?.reportSha256),
        };
        loadBtn.removeAttribute("disabled");
        renderReportBody();
        host.scheduleRender();
      })().catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        if (view.auditReport?.loadGeneration === generation) {
          view.auditReport = {
            targetKey,
            sourceKind: targetRunId ? "acp_run" : "direct_audit",
            runId: targetRunId,
            submissionId: view.activeSubmissionId,
            loadGeneration: generation,
            status: "error",
            error: message,
          };
        }
        loadBtn.removeAttribute("disabled");
        view.notice = { tone: "error", message: `Full report retrieval failed: ${message}` };
        renderReportBody();
        host.scheduleRender();
      });
    });
    panel.append(loadBtn);
  }
  renderReportBody();
  panel.append(reportContainer);
  return panel;
}

export function renderMissionPanel(view: WorkSessionViewState): HTMLElement {
  const packet = view.mission!;
  const panel = element("section", { className: "approval-card" });
  panel.append(element("div", { className: "approval-title", text: "Supervised mission" }));
  panel.append(element("div", { className: "approval-detail", text: packet.mission?.objective ?? "Mission contract" }));
  if (packet.supervisor) {
    const run = packet.supervisor;
    panel.append(element("div", { className: "approval-detail", text: `Supervisor: ${humanizeStatus(run.status)} · cycle ${run.cycleNumber}/${run.maxCycles} · ${humanizeStatus(run.autonomyMode)} · ${humanizeStatus(run.approvalMode)}${run.decisionMode ? ` · ${humanizeStatus(run.decisionMode)}` : ""}${run.repeatedFailureCount ? ` · repeated failure ${run.repeatedFailureCount}` : ""}` }));
    if (packet.modelDecision) {
      const md = packet.modelDecision;
      const budgetNote = md.inputTruncated || !md.inspectionComplete ? " · input truncated (auto-approve blocked)" : "";
      const deliveryNote = md.inputDelivered !== undefined
        ? ` · input ${md.inputDelivered ? "delivered" : "pending"}`
        : "";
      const attemptNote = md.inputDeliveryAttemptId ? ` · delivery ${md.inputDeliveryAttemptId.slice(0, 12)}` : "";
      const routingNote = md.routingAction ? ` · routing ${humanizeStatus(md.routingAction)}${md.selectedAgentId ? ` → ${md.selectedAgentId}` : ""}` : "";
      const stateLabel = md.dispatchState === "dispatched" && run.status === "evaluation_pending"
        ? "Waiting for WebUI settlement"
        : humanizeStatus(md.dispatchState);
      panel.append(element("div", {
        className: "approval-detail",
        text: `WebUI supervisor decision: ${stateLabel}${md.decision ? ` → ${humanizeStatus(md.decision)}` : ""} · attempts ${md.attemptCount}${deliveryNote}${attemptNote}${budgetNote}${routingNote} · id ${md.decisionId}`,
      }));
      if (md.summary) {
        panel.append(element("div", { className: "approval-detail", text: `Decision summary: ${md.summary}` }));
      }
      if (md.completedAt) {
        panel.append(element("div", { className: "approval-detail", text: `Settled: ${new Date(md.completedAt).toLocaleString()}` }));
      }
      if (md.lastErrorCategory) {
        panel.append(element("div", { className: "feedback-error", text: `WebUI decision error: ${humanizeStatus(md.lastErrorCategory)}` }));
      }
    }
    let progress: { blockingFindingCount?: number; failedCriterionCount?: number; passedCriterionCount?: number; failingVerificationCount?: number; unresolvedRequiredActions?: number } | undefined;
    if (run.progressJson) {
      try { progress = JSON.parse(run.progressJson) as typeof progress; } catch { /* tolerate an older/corrupt projection */ }
    }
    if (progress) {
      const requiredTotal = (progress.failedCriterionCount ?? 0) + (progress.passedCriterionCount ?? 0);
      const criteriaText = requiredTotal > 0 ? `${progress.passedCriterionCount ?? 0}/${requiredTotal} criteria passing` : "criteria pending";
      const repeatedText = run.repeatedFailureFingerprintLimit
        ? ` · repeated failure ${run.repeatedFailureCount ?? 0}/${run.repeatedFailureFingerprintLimit}`
        : "";
      panel.append(element("div", { className: "approval-detail", text: `Convergence: ${progress.blockingFindingCount ?? 0} blockers · ${criteriaText} · ${progress.failingVerificationCount ?? 0} verification failures · ${progress.unresolvedRequiredActions ?? 0} required actions${repeatedText}` }));
    }
    if (run.stallReason) panel.append(element("div", { className: "feedback-error", text: `Supervision paused: ${run.stallReason}` }));
    if (run.updatedAt) panel.append(element("div", { className: "approval-detail", text: `Last supervisor progress: ${new Date(run.updatedAt).toLocaleString()}` }));
    if (run.deadlineAt) panel.append(element("div", { className: "approval-detail", text: `Autonomous deadline: ${new Date(run.deadlineAt).toLocaleString()}` }));
    if (run.lastError) panel.append(element("div", { className: "feedback-error", text: `Supervisor error: ${run.lastError}` }));
    const mutationsAllowed = host.uiMutationsAllowed ? host.uiMutationsAllowed() : true;
    const capsForSupervisor = view.missionCapabilities;
    const canToggleSupervisor = mutationsAllowed && (
      run.status === "paused"
        ? Boolean(capsForSupervisor?.canResumeSupervisor ?? capsForSupervisor?.canContinue)
        : Boolean(capsForSupervisor?.canPauseSupervisor ?? capsForSupervisor?.canContinue)
    );
    if (canToggleSupervisor) {
      const control = element("button", { className: "feedback-btn changes", type: "button", text: run.status === "paused" ? "Resume supervisor" : "Pause supervisor" });
      control.addEventListener("click", () => {
        if (!host.getApp() || (host.uiMutationsAllowed && !host.uiMutationsAllowed())) return;
        control.setAttribute("disabled", "true");
        void host.callServerToolChecked({ name: run.status === "paused" ? "resume_supervisor_run" : "pause_supervisor_run", arguments: { workSessionId: view.workSessionId, expectedRevision: run.revision, clientMutationId: host.newClientMutationId() } })
          .then(() => host.refreshMission(view))
          .catch((error) => { view.notice = { tone: "error", message: `Supervisor control failed: ${error instanceof Error ? error.message : String(error)}` }; host.scheduleRender(); });
      });
      panel.append(control);
    }
    const canRedrive = mutationsAllowed && Boolean(capsForSupervisor?.canRedriveSupervisor ?? capsForSupervisor?.canContinue);
    if (run.status === "awaiting_human" && canRedrive) {
      const redrive = element("button", { className: "feedback-btn changes", type: "button", text: "Redrive stalled supervisor action" });
      redrive.addEventListener("click", () => {
        if (!host.getApp() || (host.uiMutationsAllowed && !host.uiMutationsAllowed())) return;
        redrive.setAttribute("disabled", "true");
        void host.callServerToolChecked({ name: "redrive_supervisor_run", arguments: { workSessionId: view.workSessionId, expectedRevision: run.revision, clientMutationId: host.newClientMutationId() } })
          .then(() => host.refreshMission(view))
          .catch((error) => { view.notice = { tone: "error", message: `Supervisor redrive failed: ${error instanceof Error ? error.message : String(error)}` }; host.scheduleRender(); });
      });
      panel.append(redrive);
    }
  }
  const effectiveStatus = new Map((packet.criterionStates ?? []).map((state) => [state.criterionId, state.status]));
  const progress = packet.criteria.map((criterion) => {
    const status = effectiveStatus.get(criterion.id) ?? "unverified";
    return `${status === "verified" ? "✓" : "○"} ${criterion.description} — ${humanizeStatus(status)}${criterion.dependsOnCriterionIds?.length ? ` · depends on ${criterion.dependsOnCriterionIds.join(", ")}` : ""}`;
  });
  for (const item of progress) panel.append(element("div", { className: "approval-detail", text: item }));
  const mutationsAllowed = host.uiMutationsAllowed ? host.uiMutationsAllowed() : true;
  const caps = view.missionCapabilities;
  // Fail-closed capability gating: never render mutating mission controls
  // unless BOTH authoritative capabilities AND live connection state permit them.
  const canVerify = mutationsAllowed && Boolean(caps?.canVerify);
  const canContinue = mutationsAllowed && Boolean(caps?.canContinue);
  const canApprove = mutationsAllowed && Boolean(caps?.canApprove);
  const blockers = packet.approval.reasons;
  if (blockers.length) {
    panel.append(element("div", { className: "feedback-error", text: `Mission predicate unmet (not a pending policy approval): ${blockers.join("; ")}` }));
  } else if (canApprove) {
    panel.append(element("div", { className: "feedback-submitted", text: "Mission evidence is complete and approval is available." }));
  } else {
    panel.append(element("div", { className: "status warning", text: "Mission evidence is complete, but approval controls are unavailable on this connection surface." }));
  }
  if (caps && (!canVerify || !canContinue || !canApprove)) {
    const unavailable = [
      !canVerify ? "verification" : undefined,
      !canContinue ? "continuation" : undefined,
      !canApprove ? "approval" : undefined,
    ].filter(Boolean).join(", ");
    panel.append(element("div", {
      className: "status warning",
      text: `Read-only mission view: ${unavailable} unavailable on this connection.${caps.reason ? ` ${caps.reason}` : ""}`,
    }));
  }
  const openFindings = packet.findings.filter((finding) => !["verified_resolved", "waived"].includes(finding.status));
  for (const finding of openFindings) {
    panel.append(element("div", { className: "approval-detail", text: `${humanizeStatus(finding.severity)} · ${humanizeStatus(finding.scope)}: ${finding.description}` }));
  }
  for (const report of packet.completionReports ?? []) {
    panel.append(element("div", { className: report.status === "passed" ? "approval-detail" : "feedback-error", text: `Final integration: ${report.status} · report ${report.reportSha256.slice(0, 12)}` }));
  }
  const refresh = element("button", { className: "feedback-btn changes", type: "button", text: "Refresh mission" });
  refresh.addEventListener("click", () => { void host.refreshMission(view); });
  panel.append(refresh);
  if (canVerify && (packet.criteria.some((criterion) => criterion.verificationCommand || criterion.runtimeProbe)
    || packet.findings.some((finding) => finding.status === "claimed_resolved" && (finding.requiredVerification?.length ?? 0) > 0))) {
    const verify = element("button", { className: "feedback-btn approve", type: "button", text: "Run declared verification" });
    verify.addEventListener("click", () => {
      if (!host.getApp()) return;
      verify.setAttribute("disabled", "true");
      void host.callServerToolChecked({ name: "run_mission_verification", arguments: { workSessionId: view.workSessionId, clientMutationId: host.newClientMutationId() } })
        .then(() => host.refreshMission(view))
        .catch((error) => { view.notice = { tone: "error", message: `Verification failed: ${error instanceof Error ? error.message : String(error)}` }; host.scheduleRender(); });
    });
    panel.append(verify);
  }
  if (canContinue && view.activeSubmissionId && !packet.approval.allowed) panel.append(renderMissionCorrectionForm(view));
  return panel;
}


export function renderMissionCorrectionForm(view: WorkSessionViewState): HTMLElement {
  const packet = view.mission!;
  const form = element("div", { className: "feedback-form" });
  const instructionsId = stableDomId(`mission-instructions-${view.workSessionId}`);
  const findingId = stableDomId(`mission-finding-${view.workSessionId}`);
  form.append(element("label", { className: "feedback-label", text: "Next bounded work order", htmlFor: instructionsId }));
  const instructions = document.createElement("textarea");
  instructions.className = "feedback-textarea";
  instructions.id = instructionsId;
  instructions.dataset.focusKey = `mission-instructions:${view.workSessionId}`;
  instructions.rows = 3;
  instructions.placeholder = "State the exact corrective work and required verification.";
  const finding = document.createElement("textarea");
  finding.className = "feedback-textarea";
  finding.id = findingId;
  finding.dataset.focusKey = `mission-finding:${view.workSessionId}`;
  finding.rows = 2;
  finding.placeholder = "Optional new blocking finding (recorded durably).";
  form.append(instructions, finding);
  const effectiveStatus = new Map((packet.criterionStates ?? []).map((state) => [state.criterionId, state.status]));
  const selectedCriteria = packet.criteria.filter((criterion) => criterion.priority === "required" && effectiveStatus.get(criterion.id) !== "verified");
  if (selectedCriteria.length) form.append(element("div", { className: "approval-detail", text: `Targets: ${selectedCriteria.map((criterion) => criterion.description).join("; ")}` }));
  const submit = element("button", { className: "feedback-btn changes", type: "button", text: "Dispatch correction round" });
  submit.addEventListener("click", () => {
    const comments = instructions.value.trim();
    if (!comments || !host.getApp()) return;
    submit.setAttribute("disabled", "true");
    void host.callServerToolChecked({
      name: "continue_supervised_work",
      arguments: {
        workSessionId: view.workSessionId,
        comments,
        findings: finding.value.trim() ? [{
          description: finding.value.trim(), requiredAction: comments, severity: "blocker", scope: "in_scope",
        }] : undefined,
        workOrder: {
          objectiveForThisTurn: comments,
          acceptanceCriterionIds: selectedCriteria.map((criterion) => criterion.id),
          requiredActions: [comments],
          requiredVerification: selectedCriteria.flatMap((criterion) => criterion.verificationCommand ? [criterion.verificationCommand] : criterion.runtimeProbe ? [`${criterion.runtimeProbe.method ?? "GET"} ${criterion.runtimeProbe.url}`] : []),
        },
        clientMutationId: host.newClientMutationId(),
      },
    }).then((result) => {
      const content = getStructuredContent<{ packet?: MissionPacketView }>(result);
      if (content?.packet) view.mission = content.packet;
      view.notice = { tone: "success", message: "Correction round queued." };
      host.scheduleRender();
    }).catch((error) => {
      view.notice = { tone: "error", message: `Correction dispatch failed: ${error instanceof Error ? error.message : String(error)}` };
      host.scheduleRender();
    });
  });
  form.append(submit);
  return form;
}


export function eventLabel(e: AgentActivityEvent): string {
  switch (e.type) {
    case "agent.run.started": return "run started";
    case "agent.run.output_delta": return String(e.payload?.text ?? "output").slice(-160);
    case "agent.run.thought_delta": return `thought: ${String(e.payload?.text ?? "").slice(-120)}`;
    case "agent.tool.started": return `→ ${String(e.payload?.tool ?? "tool")}`;
    case "agent.tool.completed": return `✓ ${String(e.payload?.tool ?? "tool")}${e.payload?.path ? " · " + e.payload.path : ""}`;
    case "agent.tool.failed": return `✗ ${String(e.payload?.tool ?? "tool")}${e.payload?.path ? " · " + e.payload.path : ""}`;
    case "agent.plan.updated": return "plan updated";
    case "worker.turn.completed": return "worker turn completed";
    case "worker.turn.completed_review_submitted": return "review barrier created";
    case "worker.attempt.exited": return "worker exited; review still open";
    case "review.submitted": return `submitted #${String(e.payload?.submissionNumber ?? "")}`;
    case "review.feedback.provided": return `feedback: ${String(e.payload?.verdict ?? "")}`;
    case "agent.run.approved": return "approved";
    case "agent.run.rejected": return "rejected";
    case "agent.run.failed": return "failed";
    case "agent.run.cancellation_requested": return "cancellation requested";
    case "agent.run.cancelled": return "cancelled";
    case "continuation.created": return "continuation queued";
    case "continuation.delivered": return "continuation delivered";
    case "agent.message.posted": {
      const kind = String(e.payload?.kind ?? "message");
      const title = e.payload?.title ? `: ${String(e.payload.title)}` : "";
      return `${kind.replace(/_/g, " ")}${title}`;
    }
    case "agent.message.resolved": return "message resolved";
    case "session.handoff": return `handed off → ${String(e.payload?.toAgent ?? "agent")}`;
    case "policy.approval_requested": return `approval needed: ${String(e.payload?.tool ?? "tool")}`;
    case "policy.approval.provided":
    case "approval.resolved":
      return "approval resolved";
    default: return e.type;
  }
}

// ── Event-driven watcher (replaces the 2.5s poll) ──
