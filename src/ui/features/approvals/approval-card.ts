/** Policy approval card and approval-center tool-card renderer. */
import type { ToolResultCard } from "../../card-types.js";
import { approvalCenterId } from "../../approval-center.js";
import { ensureWorkSessionView, mergePendingApproval, workSessionViews } from "../../session-views.js";
import type { PolicyApprovalView, WorkSessionViewState } from "../../session-view-types.js";
import { element } from "../../ui-dom.js";
import { formatElapsed } from "../../ui-format.js";
import { getFeedbackHost } from "../feedback-host.js";
import {
  parseApprovalPresentation,
  parsePolicyApprovalOptions,
  reportApprovalPresentation,
} from "./approval-presentation.js";
import { reconcilePolicyApproval, submitPolicyApproval } from "./approval-controller.js";

export function renderApprovalCenterCard(card: ToolResultCard): void {
  const host = getFeedbackHost();
  const summary = (card.summary ?? {}) as Record<string, unknown>;
  const approvals = Array.isArray(summary.approvals)
    ? summary.approvals as Array<Record<string, unknown>>
    : [];
  const declaresWorkspaceContext = typeof summary.workspaceId === "string" || summary.workspaceId === null;
  const declaredWorkspaceId = typeof summary.workspaceId === "string" && summary.workspaceId.length > 0
    ? summary.workspaceId
    : null;
  const workspaces = Array.isArray(summary.workspaces)
    ? (summary.workspaces as Array<unknown>).flatMap((entry): Array<{ workspaceId: string; count: number }> => {
      if (!entry || typeof entry !== "object") return [];
      const obj = entry as Record<string, unknown>;
      return typeof obj.workspaceId === "string" && typeof obj.count === "number"
        ? [{ workspaceId: obj.workspaceId, count: obj.count }]
        : [];
    })
    : [];
  if (declaredWorkspaceId) {
    openApprovalCenterForWorkspace(declaredWorkspaceId, approvals);
    return;
  }
  if (declaresWorkspaceContext) {
    if (workspaces.length > 1) {
      renderApprovalWorkspaceChooser(workspaces);
      return;
    }
    if (workspaces.length === 1) {
      openApprovalCenterForWorkspace(workspaces[0].workspaceId, approvals);
      return;
    }
    renderApprovalCenterEmpty();
    return;
  }
  const inferredWorkspaceId = host.getActiveWorkspaceId()
    ?? (typeof approvals[0]?.workspaceId === "string" ? approvals[0].workspaceId : undefined)
    ?? (typeof approvals[0]?.workspaceSessionId === "string" ? approvals[0].workspaceSessionId : undefined);
  if (!inferredWorkspaceId) {
    host.renderEmpty("Approval center requires a workspace context.", "error");
    return;
  }
  openApprovalCenterForWorkspace(inferredWorkspaceId, approvals);
}

function openApprovalCenterForWorkspace(workspaceId: string, approvals: Array<Record<string, unknown>>): void {
  const host = getFeedbackHost();
  if (host.getActiveWorkspaceId() !== workspaceId) host.activateWorkspace(workspaceId);
  const center = ensureWorkSessionView(approvalCenterId(workspaceId), workspaceId, "");
  center.policyApprovals.clear();
  for (const approval of approvals) {
    mergePendingApproval(center, {
      approvalId: String(approval.id ?? approval.approvalId ?? ""),
      workspaceId: typeof approval.workspaceId === "string" ? approval.workspaceId : workspaceId,
      workspaceSessionId: typeof approval.workspaceSessionId === "string" ? approval.workspaceSessionId : workspaceId,
      workSessionId: typeof approval.workSessionId === "string" ? approval.workSessionId : undefined,
      kind: typeof approval.kind === "string" ? approval.kind : undefined,
      title: typeof approval.title === "string" ? approval.title : undefined,
      description: typeof approval.description === "string" ? approval.description : undefined,
      risk: typeof approval.risk === "string" ? approval.risk : undefined,
      tool: typeof approval.tool === "string" ? approval.tool : undefined,
      path: typeof approval.path === "string" ? approval.path : undefined,
      command: typeof approval.command === "string" ? approval.command : undefined,
      origin: approval.origin === "direct_mcp" || approval.origin === "work_session" ? approval.origin : undefined,
      conversationId: typeof approval.conversationId === "string" ? approval.conversationId : undefined,
      orphanedAt: typeof approval.orphanedAt === "string" ? approval.orphanedAt : undefined,
      reattachDeadline: typeof approval.reattachDeadline === "string" ? approval.reattachDeadline : undefined,
      liveWaiterCount: typeof approval.liveWaiterCount === "number" ? approval.liveWaiterCount : undefined,
      requestedAt: typeof approval.requestedAt === "string" ? approval.requestedAt : undefined,
      createdAt: typeof approval.createdAt === "string" ? approval.createdAt : undefined,
      expiresAt: typeof approval.expiresAt === "string" ? approval.expiresAt : undefined,
      options: parsePolicyApprovalOptions(approval.options),
      presentation: parseApprovalPresentation(approval.presentation),
    }, workspaceId);
  }
  center.pendingApprovalCount = center.policyApprovals.size;
  host.setSelectedWorkSessionId(center.workSessionId);
  host.setLastToolCard(null);
  host.scheduleRender();
}

function renderApprovalWorkspaceChooser(workspaces: Array<{ workspaceId: string; count: number }>): void {
  const host = getFeedbackHost();
  const main = element("main", { className: "shell" });
  const section = element("section", { className: "tool-card agent" });
  section.append(
    element("div", { className: "tool-title", text: "Workspace approvals" }),
    element("div", {
      className: "tool-label",
      text: "Pending approvals span multiple workspaces. Choose a workspace to review its approvals.",
    }),
  );
  const list = element("div", { className: "approval-list" });
  for (const entry of workspaces) {
    const button = element("button", {
      className: "session-switcher-item approval-workspace-choice",
      type: "button",
      text: `${entry.workspaceId} — ${entry.count} pending operation${entry.count === 1 ? "" : "s"}`,
      ariaLabel: `Open approvals for workspace ${entry.workspaceId}`,
    });
    button.dataset.focusKey = `approval-workspace-choice:${entry.workspaceId}`;
    button.addEventListener("click", () => {
      host.setLastToolCard(null);
      openApprovalCenterForWorkspace(entry.workspaceId, []);
      host.rehydrateWorkspaceApprovals(entry.workspaceId);
    });
    list.append(button);
  }
  section.append(list);
  main.append(section);
  host.replaceSurfaceChildren(main);
  host.maybeAppendAgentBar();
}

function renderApprovalCenterEmpty(): void {
  const host = getFeedbackHost();
  const main = element("main", { className: "shell" });
  const section = element("section", { className: "tool-card agent" });
  section.append(
    element("div", { className: "tool-title", text: "Workspace approvals" }),
    element("div", { className: "empty muted", text: "No pending approvals." }),
  );
  main.append(section);
  host.replaceSurfaceChildren(main);
  host.maybeAppendAgentBar();
}

export function renderPolicyApproval(view: WorkSessionViewState, approval: PolicyApprovalView): HTMLElement {
  const host = getFeedbackHost();
  const item = element("div", { className: "approval-card" });
  item.dataset.approvalId = approval.approvalId;
  item.tabIndex = -1;
  const title = element("div", { className: "approval-title", text: approval.title ?? approval.tool });
  const workspace = approval.workspaceId ?? host.getActiveWorkspaceId() ?? view.workspaceSessionId;
  const source = approval.origin === "work_session"
    ? `Work session${approval.workSessionId ? ` · ${approval.workSessionId}` : ""}`
    : `Direct MCP${approval.conversationId ? ` · ${approval.conversationId}` : ""}`;
  const lifecycle = approval.orphanedAt
    ? ` · orphaned ${new Date(approval.orphanedAt).toLocaleString()}${approval.reattachDeadline ? ` · reattach until ${new Date(approval.reattachDeadline).toLocaleString()}` : ""}`
    : approval.liveWaiterCount !== undefined
      ? ` · ${approval.liveWaiterCount} live waiter${approval.liveWaiterCount === 1 ? "" : "s"}`
      : "";
  const requestedAt = approval.requestedAt ?? approval.createdAt;
  const requestedMs = requestedAt ? Date.parse(requestedAt) : Number.NaN;
  const age = Number.isFinite(requestedMs)
    ? ` · age ${formatElapsed(Math.max(0, Date.now() - requestedMs))}`
    : "";
  const expiresMs = approval.expiresAt ? Date.parse(approval.expiresAt) : Number.NaN;
  const expired = Number.isFinite(expiresMs) && expiresMs <= Date.now();
  const reattachDeadlineMs = approval.reattachDeadline ? Date.parse(approval.reattachDeadline) : Number.NaN;
  const reattachExpired = Boolean(approval.orphanedAt) && Number.isFinite(reattachDeadlineMs) && reattachDeadlineMs <= Date.now();
  const expiry = Number.isFinite(expiresMs)
    ? expired ? " · expired" : ` · expires ${new Date(expiresMs).toLocaleString()}`
    : "";
  const presentationState = approval.presentation?.state;
  const presentationLabel = presentationState ? ` · presentation ${presentationState}` : "";
  const metadata = element("div", {
    className: "approval-meta",
    text: `${source} · workspace ${workspace ?? "unknown"} · ${approval.tool}${approval.risk ? ` · risk ${approval.risk}` : ""}${age}${expiry}${lifecycle}${presentationLabel} · approval ${approval.approvalId}`,
  });
  const detail = element("div", {
    className: "approval-detail",
    text: approval.description ?? approval.command ?? approval.path ?? approval.matchedPattern ?? approval.approvalKey ?? approval.approvalId,
  });
  const buttons = element("div", { className: "feedback-buttons" });
  if (presentationState && ["delivery_pending", "presented", "acknowledged"].includes(presentationState)) {
    // K-006: reporting is deferred until the card is CONNECTED to the active
    // document — construction alone proves nothing about visibility. The
    // DOM check runs inside the microtask, after the caller has had the
    // chance to append `item`; a disconnected card never reports.
    queueMicrotask(() => {
      if (!item.isConnected) return;
      const currentView = workSessionViews.get(view.workSessionId);
      const currentApproval = currentView?.policyApprovals.get(approval.approvalId);
      if (currentApproval && currentApproval.presentationUiGeneration === approval.presentationUiGeneration) {
        void reportApprovalPresentation(view, currentApproval);
      }
    });
  }
  if (expired || reattachExpired) {
    item.append(title, metadata, detail, element("div", {
      className: "feedback-error",
      text: expired
        ? "This approval has expired and is no longer actionable. Refresh the workspace state."
        : "This detached approval can no longer be reattached. Refresh the workspace state.",
    }));
    return item;
  }
  const suppliedOptions = approval.options;
  const invalidOptions = suppliedOptions?.some((option) => option.scope === "work_session" && !approval.workSessionId) ?? false;
  if (!suppliedOptions?.length || invalidOptions) {
    item.append(title, metadata, detail);
    if (approval.approvalRecoveryUnavailable) {
      item.dataset.approvalCondition = "approval_recovery_unavailable";
      item.append(element("div", {
        className: "feedback-error",
        text: `Authoritative approval options could not be retrieved (${approval.recoveryError ?? "recovery unavailable"}). Decision buttons remain disabled until options are retrieved from the server.`,
      }));
      const retry = element("button", {
        className: "notice-action",
        type: "button",
        text: "Retry authoritative retrieval",
      });
      retry.addEventListener("click", () => {
        host.rehydrateWorkspaceApprovals(view.workspaceSessionId);
      });
      item.append(retry);
    } else {
      item.append(element("div", {
        className: "feedback-error",
        text: invalidOptions
          ? "Approval options are inconsistent with the bound work session. No action is available until the server refreshes this request."
          : "Approval options were not supplied by the server. No action is available (fail-closed).",
      }));
    }
    if (approval.error) item.append(element("div", { className: "feedback-error", text: approval.error }));
    return item;
  }
  const options = suppliedOptions.filter((option) => option.scope !== "work_session" || Boolean(approval.workSessionId));
  if (options.length === 0) {
    item.append(element("div", { className: "feedback-error", text: "No valid approval option is available for this request." }));
    return item;
  }
  const truncatedApproval = approval.previewTruncated === true && Boolean(approval.command);
  const truncationAcknowledged = !truncatedApproval || Boolean(host.truncationAcknowledgedApprovals?.has(approval.approvalId));
  if (truncatedApproval) {
    item.append(element("div", {
      className: "feedback-error",
      text: `Command preview is TRUNCATED: the full command is ${approval.commandLength ?? "unknown"} characters and only a redacted preview is shown. Review the full command out-of-band before approving; approving without seeing it authorizes effects you have not read.`,
    }));
    const acknowledge = element("label", { className: "approval-option" });
    const checkbox = element("input", { type: "checkbox" }) as HTMLInputElement;
    checkbox.checked = host.truncationAcknowledgedApprovals?.has(approval.approvalId) ?? false;
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) host.truncationAcknowledgedApprovals?.add(approval.approvalId);
      else host.truncationAcknowledgedApprovals?.delete(approval.approvalId);
      host.render();
    });
    acknowledge.append(checkbox, Object.assign(document.createElement("span"), { textContent: "I understand the preview is incomplete and have verified the full command another way" }));
    item.append(acknowledge);
  }
  const makeButton = (option: NonNullable<PolicyApprovalView["options"]>[number]): HTMLButtonElement => {
    const cls = option.effect === "deny" ? "reject" : option.effect === "changes_requested" ? "changes" : "approve";
    const confirmationKey = `${approval.approvalId}:${option.id}`;
    const needsConfirmation = option.scope === "workspace" && !host.workspaceApprovalConfirmations.has(confirmationKey);
    const presentationBlocksDecision = presentationState === "pending"
      || presentationState === "expired"
      || presentationState === "presentation_unavailable";
    const btn = element("button", {
      className: `feedback-btn ${cls}${option.scope === "workspace" ? " broad-scope" : ""}`,
      type: "button",
      text: needsConfirmation ? `Confirm ${option.label}` : option.label,
      disabled: !host.uiMutationsAllowed() || approval.uiState === "submitting" || approval.uiState === "outcome_unknown" || !truncationAcknowledged || presentationBlocksDecision,
    });
    btn.dataset.focusKey = `approval:${approval.approvalId}:${option.id}`;
    const scopeDescription = option.scope === "workspace"
      ? "Applies to matching operations across this workspace."
      : option.scope === "work_session"
        ? "Applies only to this work session."
        : option.scope === "once"
          ? "Applies to this operation only."
          : "The server did not provide a reusable scope for this action; its consequence is server-defined.";
    buttons.append(element("span", { className: "approval-option-help", text: scopeDescription }));
    btn.addEventListener("click", () => {
      if (option.scope === "workspace" && !host.workspaceApprovalConfirmations.has(confirmationKey)) {
        host.workspaceApprovalConfirmations.add(confirmationKey);
        host.render();
        return;
      }
      void submitPolicyApproval(view, approval.approvalId, option.id);
    });
    return btn;
  };
  const optionRows = options.map((option) => {
    const row = element("div", { className: "approval-option" });
    const button = makeButton(option);
    const help = buttons.lastElementChild;
    if (help) buttons.removeChild(help);
    row.append(button);
    if (help) row.append(help);
    return row;
  });
  buttons.append(...optionRows);
  item.append(title, metadata, detail, buttons);
  if (approval.uiState === "outcome_unknown") {
    const refresh = element("button", { className: "notice-action", type: "button", text: "Refresh approval status", disabled: !host.uiMutationsAllowed() });
    refresh.addEventListener("click", () => { void reconcilePolicyApproval(view, approval.approvalId); });
    item.append(element("div", { className: "feedback-error", text: "Approval outcome is unknown after a connection interruption. Refresh the authoritative pending state before trying again." }), refresh);
  }
  if (approval.presentationError) item.append(element("div", { className: "feedback-error", text: approval.presentationError }));
  if (approval.error) item.append(element("div", { className: "feedback-error", text: approval.error }));
  return item;
}
