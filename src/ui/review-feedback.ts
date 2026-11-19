/**
 * Review feedback + policy approval surfaces: legacy (tool-card) feedback,
 * submission-scoped feedback, and the per-approval policy cards. Extracted
 * verbatim from ui/workspace-app.tsx (P1.4). Mutable app state (active
 * workspace, confirmation memory, last card, mutation allowance) is reached
 * through an explicit host binding installed at boot, keeping this module's
 * state ownership explicit.
 */
import type { App } from "@modelcontextprotocol/ext-apps";
import type { ToolResultCard } from "./card-types.js";
import { element, stableDomId } from "./ui-dom.js";
import { formatElapsed } from "./ui-format.js";
import {
  AmbiguousMutationError,
  callServerToolChecked,
  getStructuredContent,
} from "./server-tool-call.js";
import { approvalCenterId } from "./approval-center.js";
import { bumpApprovalGeneration, ensureWorkSessionView, mergePendingApproval, newApprovalUiGeneration, recordApprovalOutcome, workSessionViews } from "./session-views.js";
import type {
  ApprovalOutcome,
  MissionPacketView,
  PolicyApprovalView,
  PolicyGrantView,
  PendingApprovalRecord,
  ReviewSubmissionView,
  WorkSessionViewState,
} from "./session-view-types.js";
import type { ReviewFile } from "../review-submission.js";

export interface FeedbackHost {
  hydrateWorkSessionSnapshot(view: WorkSessionViewState): Promise<void>;
  getApp(): App | null;
  render(): void;
  scheduleRender(): void;
  uiMutationsAllowed(): boolean;
  newClientMutationId(): string;
  activateWorkspace(workspaceId: string): void;
  renderEmpty(message: string, tone: "muted" | "error"): void;
  workspaceApprovalConfirmations: Set<string>;
  /** Approvals whose truncated command preview the reviewer explicitly acknowledged. */
  truncationAcknowledgedApprovals?: Set<string>;
  getActiveWorkspaceId(): string | null;
  getSelectedWorkSessionId(): string | null;
  setSelectedWorkSessionId(v: string | null): void;
  setLastToolCard(v: ToolResultCard | null): void;
  replaceSurfaceChildren(...children: HTMLElement[]): void;
  maybeAppendAgentBar(): void;
  rehydrateWorkspaceApprovals(workspaceId: string): void;
}

let host: FeedbackHost;
export function setFeedbackHost(next: FeedbackHost): void {
  host = next;
}

export function reviewCardFromSubmission(submission: ReviewSubmissionView, sessionId: string): ToolResultCard {
  return {
    tool: "submit_for_review",
    workSessionId: sessionId,
    summary: {
      submissionId: submission.submissionId,
      submissionNumber: submission.submissionNumber,
      reviewEpoch: submission.reviewEpoch,
      diffSha256: submission.diffSha256,
      additions: submission.additions,
      removals: submission.removals,
    },
    files: submission.files.map((file) => ({
      path: file.path,
      previousPath: file.previousPath,
      operation: file.operation === "add" || file.operation === "update" || file.operation === "delete" || file.operation === "move"
        ? file.operation
        : undefined,
      type: file.type,
      additions: file.additions,
      removals: file.removals,
    })),
    payload: { patch: submission.patch },
  };
}

export const legacyFeedbackState = new Map<string, { submitted: boolean; submitting: boolean; outcomeUnknown?: boolean; error?: string }>();

export function legacyReviewKey(card: ToolResultCard): string {
  return String(card.summary?.submissionId ?? `${card.summary?.sessionId ?? "unknown"}:${card.tool}`);
}

export function renderFeedbackFormForSession(sessionId: string, card: ToolResultCard): HTMLElement {
  const container = element("div", { className: "feedback-form" });
  const textareaId = stableDomId(`legacy-feedback-${legacyReviewKey(card)}`);
  const label = element("label", { className: "feedback-label", text: "Review feedback", htmlFor: textareaId });
  const textarea = document.createElement("textarea");
  textarea.className = "feedback-textarea";
  textarea.id = textareaId;
  textarea.dataset.focusKey = `legacy-feedback:${legacyReviewKey(card)}`;
  textarea.placeholder = "Tell the agent what to fix, or leave blank for a clean approve/reject.";
  textarea.rows = 3;

  const state = legacyFeedbackState.get(legacyReviewKey(card)) ?? { submitted: false, submitting: false };
  if (state.error) {
    container.append(element("div", { className: "feedback-error", text: state.error }));
  }
  if (state.outcomeUnknown) {
    const refresh = element("button", { className: "notice-action", type: "button", text: "Refresh review status", disabled: state.submitting || !host.uiMutationsAllowed() });
    refresh.addEventListener("click", () => { void reconcileLegacyFeedbackOutcome(sessionId, card); });
    container.append(element("div", { className: "feedback-error", text: "Feedback outcome is unknown after a connection interruption. Refresh before trying again." }), refresh);
  }

  const buttonRow = element("div", { className: "feedback-buttons" });

  const makeButton = (verdict: string, text: string, cls: string): HTMLButtonElement => {
    const btn = element("button", { className: `feedback-btn ${cls}`, type: "button", text });
    // P1 #11: disable verdict buttons while a submission is in flight so the
    // reviewer cannot double-submit or fire overlapping feedback calls.
    if (state.submitting || state.outcomeUnknown || !host.uiMutationsAllowed()) btn.disabled = true;
    btn.addEventListener("click", () => {
      submitFeedbackForSession(sessionId, card, verdict, textarea.value.trim() || undefined);
    });
    return btn;
  };

  buttonRow.append(
    makeButton("approve", "Approve", "approve"),
    makeButton("changes_requested", "Request Changes", "changes"),
    makeButton("reject", "Reject", "reject"),
  );

  container.append(label, textarea, buttonRow);
  return container;
}

export async function submitFeedbackForSession(sessionId: string, card: ToolResultCard, verdict: string, comments?: string): Promise<void> {
  if (!sessionId || !host.getApp()) return;
  if (verdict === "changes_requested" && !comments?.trim()) {
    legacyFeedbackState.set(legacyReviewKey(card), { submitted: false, submitting: false, error: "Request Changes requires concrete instructions for the agent." });
    host.scheduleRender();
    return;
  }
  const key = legacyReviewKey(card);
  legacyFeedbackState.set(key, { submitted: false, submitting: true });
  host.scheduleRender();
  try {
    await callServerToolChecked({
      name: "provide_review_feedback",
      arguments: {
        sessionId,
        submissionId: typeof card.summary?.submissionId === "string" ? card.summary.submissionId : undefined,
        diffSha256: typeof card.summary?.diffSha256 === "string" ? card.summary.diffSha256 : undefined,
        reviewEpoch: typeof card.summary?.reviewEpoch === "number" ? card.summary.reviewEpoch : undefined,
        verdict,
        comments,
        clientMutationId: host.newClientMutationId(),
      },
    });
    legacyFeedbackState.set(key, { submitted: true, submitting: false });
    host.scheduleRender();
  } catch (err) {
    // P1 #11: surface the transport / worker execution failure instead of
    // swallowing it — the reviewer needs to know the feedback did not land.
    legacyFeedbackState.set(key, {
      submitted: false,
      submitting: false,
      outcomeUnknown: err instanceof AmbiguousMutationError,
      error: err instanceof AmbiguousMutationError
        ? "Feedback outcome is unknown after a connection interruption. Refresh authoritative review state before trying again."
        : "Failed to submit feedback: " + (err instanceof Error ? err.message : String(err)),
    });
    host.scheduleRender();
  }
}

export async function reconcileLegacyFeedbackOutcome(sessionId: string, card: ToolResultCard): Promise<void> {
  const key = legacyReviewKey(card);
  const current = legacyFeedbackState.get(key) ?? { submitted: false, submitting: false, outcomeUnknown: true };
  legacyFeedbackState.set(key, { ...current, submitting: true });
  host.render();
  try {
    const view = ensureWorkSessionView(sessionId, host.getActiveWorkspaceId() ?? "", "");
    await host.hydrateWorkSessionSnapshot(view);
    const expectedSubmissionId = typeof card.summary?.submissionId === "string" ? card.summary.submissionId : undefined;
    if (expectedSubmissionId && view.latestFeedback?.submissionId === expectedSubmissionId) {
      legacyFeedbackState.set(key, { submitted: true, submitting: false });
    } else {
      legacyFeedbackState.set(key, {
        submitted: false,
        submitting: false,
        outcomeUnknown: true,
        error: "Authoritative review state does not confirm this feedback yet. Keep the action paused and refresh again later.",
      });
    }
  } catch (error) {
    legacyFeedbackState.set(key, {
      submitted: false,
      submitting: false,
      outcomeUnknown: true,
      error: `Review reconciliation did not complete: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  host.render();
}

export function renderFeedbackSubmittedGlobal(): HTMLElement {
  return element("div", { className: "feedback-submitted", text: "Feedback submitted. The waiting agent has been notified." });
}

export function renderApprovalCenterCard(card: ToolResultCard): void {
  const summary = (card.summary ?? {}) as Record<string, unknown>;
  const approvals = Array.isArray(summary.approvals)
    ? summary.approvals as Array<Record<string, unknown>>
    : [];
  // C.1: the tool result declares its workspace context explicitly. A null
  // binding with an explicit (possibly empty) chooser set is authoritative —
  // never silent, never inferred.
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
    // C.2: approvals spanning multiple workspaces get a usable chooser
    // instead of silently binding one workspace.
    if (workspaces.length > 1) {
      renderApprovalWorkspaceChooser(workspaces);
      return;
    }
    if (workspaces.length === 1) {
      openApprovalCenterForWorkspace(workspaces[0].workspaceId, approvals);
      return;
    }
    // C.7: an explicitly empty center is an honest empty state, not an
    // authorization or recovery failure and not a workspace-context error.
    renderApprovalCenterEmpty();
    return;
  }
  // Legacy cards (no declared context): bind the active workspace, else the
  // first approval's own workspace, else fail closed with an explicit error.
  const inferredWorkspaceId = host.getActiveWorkspaceId()
    ?? (typeof approvals[0]?.workspaceId === "string" ? approvals[0].workspaceId : undefined)
    ?? (typeof approvals[0]?.workspaceSessionId === "string" ? approvals[0].workspaceSessionId : undefined);
  if (!inferredWorkspaceId) {
    host.renderEmpty("Approval center requires a workspace context.", "error");
    return;
  }
  openApprovalCenterForWorkspace(inferredWorkspaceId, approvals);
}

/** Open one workspace's approval center from a card payload, then select it. */
function openApprovalCenterForWorkspace(workspaceId: string, approvals: Array<Record<string, unknown>>): void {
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

/**
 * C.2: the global workspace chooser. When pending approvals span more than
 * one workspace the reviewer picks which workspace's center to open instead
 * of the client silently binding one.
 */
function renderApprovalWorkspaceChooser(workspaces: Array<{ workspaceId: string; count: number }>): void {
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
      // The card payload is global; the chosen workspace's own pending rows
      // are re-read from the authoritative listing promptly (C.3).
      host.rehydrateWorkspaceApprovals(entry.workspaceId);
    });
    list.append(button);
  }
  section.append(list);
  main.append(section);
  host.replaceSurfaceChildren(main);
  host.maybeAppendAgentBar();
}

/** C.7: the honest, explicitly empty approval-center state. */
function renderApprovalCenterEmpty(): void {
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

// ── Work-session feedback form ────────────────────────

export function renderFeedbackFormForSubmission(view: WorkSessionViewState, submission: ReviewSubmissionView): HTMLElement {
  const container = element("div", { className: "feedback-form" });
  const textareaId = stableDomId(`feedback-${submission.submissionId}`);
  const label = element("label", { className: "feedback-label", text: "Review feedback", htmlFor: textareaId });
  const textarea = document.createElement("textarea");
  textarea.className = "feedback-textarea";
  textarea.id = textareaId;
  textarea.dataset.focusKey = `feedback:${submission.submissionId}`;
  textarea.placeholder = "Tell the agent what to fix, or leave blank for a clean approve/reject.";
  textarea.rows = 3;

  const submissionId = submission.submissionId;
  const state = view.feedbackStateBySubmission.get(submissionId);
  const isSubmitting = state === "submitting";
  const isError = state === "error";
  const outcomeUnknown = state === "outcome_unknown";
  // P1 (audit): an incomplete-coverage submission cannot be ordinarily
  // approved. The reviewer must check the explicit acknowledgment, which is
  // then sent as acceptIncompleteCoverage (the server independently refuses an
  // approval without it — the checkbox only unlocks the attempt).
  const hasIncompleteCoverage = submission.coverage?.status === "incomplete";
  const hasUnknownCoverage = submission.coverage?.status === "unknown";
  const acceptCoverageId = stableDomId(`accept-coverage-${submission.submissionId}`);
  const acceptCoverage = document.createElement("input");
  acceptCoverage.type = "checkbox";
  acceptCoverage.id = acceptCoverageId;
  acceptCoverage.className = "coverage-accept-checkbox";
  const coverageWarning = element("div", { className: "feedback-error coverage-warning" });
  if (hasIncompleteCoverage) {
    coverageWarning.append(
      element("div", {
        text: `⚠ Incomplete checkpoint coverage: this diff does not represent mutations in ${submission.coverage!.uncoveredPaths.join(", ")}. `
          + `Review these paths out-of-band before approving (${submission.coverage!.reasons.join("; ")}).`,
      }),
    );
  } else if (hasUnknownCoverage) {
    coverageWarning.append(
      element("div", {
        text: "⚠ Checkpoint coverage is unknown. This submission cannot be approved until it is resubmitted with a successful coverage assessment.",
      }),
    );
  }
  const acceptLabel = element("label", { className: "coverage-accept-label", htmlFor: acceptCoverageId });
  const acceptText = element("span", {
    text: "I reviewed the listed paths out-of-band and accept the incomplete checkpoint coverage.",
  });
  acceptLabel.append(acceptCoverage, acceptText);

  if (isError && view.feedbackErrorBySubmission.get(submissionId)) {
    container.append(element("div", { className: "feedback-error", text: view.feedbackErrorBySubmission.get(submissionId) ?? "" }));
  }
  if (hasIncompleteCoverage) {
    container.append(coverageWarning, acceptLabel);
  } else if (hasUnknownCoverage) {
    container.append(coverageWarning);
  }
  if (outcomeUnknown) {
    container.append(element("div", { className: "feedback-error", text: "Feedback outcome is unknown after a connection interruption. Refresh authoritative session state before trying again." }));
    const refresh = element("button", { className: "notice-action", type: "button", text: "Refresh session state", disabled: !host.uiMutationsAllowed() });
    refresh.addEventListener("click", () => { void reconcileFeedbackOutcome(view, submissionId); });
    container.append(refresh);
  }

  const buttonRow = element("div", { className: "feedback-buttons" });

  const makeButton = (verdict: string, text: string, cls: string): HTMLButtonElement => {
    const btn = element("button", { className: `feedback-btn ${cls}`, type: "button", text });
    // P1 #11: disable verdict buttons while a submission is in flight.
    if (isSubmitting || outcomeUnknown || !host.uiMutationsAllowed()) btn.disabled = true;
    if (verdict === "approve" && (hasIncompleteCoverage || hasUnknownCoverage)) {
      // Locked until the explicit acknowledgment is checked; re-render on toggle.
      btn.disabled = true;
      acceptCoverage.addEventListener("change", () => {
        btn.disabled = !acceptCoverage.checked || isSubmitting || outcomeUnknown || !host.uiMutationsAllowed();
      });
    }
    btn.addEventListener("click", () => {
      submitFeedbackForSubmission(view, submission, verdict, textarea.value.trim() || undefined, verdict === "approve" && hasIncompleteCoverage ? acceptCoverage.checked : false);
    });
    return btn;
  };

  buttonRow.append(
    makeButton("approve", view.mission ? "Check Mission Approval" : "Approve", "approve"),
    makeButton("changes_requested", "Request Changes", "changes"),
    makeButton("reject", "Reject", "reject"),
  );

  container.append(label, textarea, buttonRow);
  return container;
}

export async function submitFeedbackForSubmission(view: WorkSessionViewState, submission: ReviewSubmissionView, verdict: string, comments?: string, acceptIncompleteCoverage = false): Promise<void> {
  if (!host.getApp()) return;
  const submissionId = submission.submissionId;
  if (verdict === "changes_requested" && !comments?.trim()) {
    view.feedbackStateBySubmission.set(submissionId, "error");
    view.feedbackErrorBySubmission.set(submissionId, "Request Changes requires concrete instructions for the agent.");
    host.render();
    return;
  }
  view.feedbackStateBySubmission.set(submissionId, "submitting");
  view.feedbackErrorBySubmission.delete(submissionId);
  host.render();
  try {
    if (verdict === "approve" && view.mission) {
      const result = await callServerToolChecked({
        name: "approve_supervised_work",
        arguments: { workSessionId: view.workSessionId, comments, clientMutationId: host.newClientMutationId() },
      });
      const approval = getStructuredContent<{ approved?: boolean; reasons?: string[]; packet?: MissionPacketView }>(result);
      if (!approval?.approved) {
        throw new Error(approval?.reasons?.join("; ") || "Mission approval remains blocked.");
      }
      if (approval.packet) view.mission = approval.packet;
    } else {
      await callServerToolChecked({
        name: "provide_review_feedback",
        arguments: {
          sessionId: view.workSessionId,
          submissionId,
          diffSha256: submission.diffSha256,
          reviewEpoch: submission.reviewEpoch,
          verdict,
          comments,
          // P1 (audit): only ever true when the reviewer explicitly checked the
          // incomplete-coverage acknowledgment for a flagged submission.
          ...(verdict === "approve" && submission.coverage?.status === "incomplete" ? { acceptIncompleteCoverage } : {}),
          clientMutationId: host.newClientMutationId(),
        },
      });
    }
    view.feedbackStateBySubmission.set(submissionId, "submitted");
    view.feedbackMessage = "Feedback submitted. The waiting agent has been notified.";
  } catch (err) {
    // P1 #11: surface the transport / worker execution failure instead of
    // leaving the reviewer blind.
    view.feedbackStateBySubmission.set(submissionId, err instanceof AmbiguousMutationError ? "outcome_unknown" : "error");
    view.feedbackErrorBySubmission.set(
      submissionId,
      "Failed to submit feedback: " + (err instanceof Error ? err.message : String(err)),
    );
  }
  host.render();
}

export async function reconcileFeedbackOutcome(view: WorkSessionViewState, submissionId: string): Promise<void> {
  if (!host.getApp() || !host.uiMutationsAllowed()) return;
  try {
    await host.hydrateWorkSessionSnapshot(view);
    if (view.latestFeedback?.submissionId === submissionId) {
      view.feedbackStateBySubmission.set(submissionId, "submitted");
      view.feedbackErrorBySubmission.delete(submissionId);
    } else {
      view.feedbackStateBySubmission.set(submissionId, "outcome_unknown");
      view.feedbackErrorBySubmission.set(submissionId, "The session is refreshed, but this feedback outcome is still not authoritative. Do not submit again until the review state is confirmed.");
    }
  } catch (error) {
    view.feedbackStateBySubmission.set(submissionId, "outcome_unknown");
    view.feedbackErrorBySubmission.set(submissionId, `Review state refresh failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  host.render();
}

export function renderFeedbackSubmitted(view: WorkSessionViewState): HTMLElement {
  return element("div", { className: "feedback-submitted", text: view.feedbackMessage ?? "Feedback submitted. The waiting agent has been notified." });
}

async function reportApprovalPresentation(
  view: WorkSessionViewState,
  approval: PolicyApprovalView,
): Promise<boolean> {
  if (!host.getApp() || !host.uiMutationsAllowed()) return false;
  // Verify the approval is still in the active view and the generation matches.
  const currentView = workSessionViews.get(view.workSessionId);
  const currentApproval = currentView?.policyApprovals.get(approval.approvalId);
  if (!currentApproval || currentApproval.presentationUiGeneration !== approval.presentationUiGeneration) {
    return false; // Approval no longer in active surface or generation changed
  }
  const presentation = approval.presentation;
  if (!presentation?.deliveryCorrelationId || !presentation.reviewerContextId) return false;
  if (!["delivery_pending", "presented", "acknowledged"].includes(presentation.state)) return false;
  const uiGeneration = approval.presentationUiGeneration ?? newApprovalUiGeneration(approval.approvalId);
  approval.presentationUiGeneration = uiGeneration;
  if (approval.presentationReportedGeneration === uiGeneration && approval.presentationRuntimeCorrelationId) return true;
  try {
    const result = await callServerToolChecked({
      name: "report_approval_presentation",
      arguments: {
        approvalId: approval.approvalId,
        workspaceId: approval.workspaceId ?? view.workspaceSessionId,
        reviewerContextId: presentation.reviewerContextId,
        uiGeneration,
        deliveryCorrelationId: presentation.deliveryCorrelationId,
      },
    });
    const projected = getStructuredContent<{ presentation?: PolicyApprovalView["presentation"] }>(result)?.presentation;
    if (!projected) return false;
    approval.presentation = projected;
    approval.presentationReportedGeneration = uiGeneration;
    approval.presentationRuntimeCorrelationId = projected.presentationCorrelationId;
    approval.presentationError = undefined;
    host.scheduleRender();
    return true;
  } catch (error) {
    approval.presentationError = `Approval presentation could not be recorded: ${error instanceof Error ? error.message : String(error)}`;
    host.scheduleRender();
    return false;
  }
}

async function acknowledgeApprovalPresentation(
  view: WorkSessionViewState,
  approval: PolicyApprovalView,
): Promise<boolean> {
  if (!approval.presentation) return true;
  const uiGeneration = approval.presentationUiGeneration ?? newApprovalUiGeneration(approval.approvalId);
  approval.presentationUiGeneration = uiGeneration;
  if (approval.presentationAcknowledgedGeneration === uiGeneration) return true;
  if (!await reportApprovalPresentation(view, approval)) return false;
  const presentation = approval.presentation;
  const presentationCorrelationId = approval.presentationRuntimeCorrelationId;
  if (!presentation?.deliveryCorrelationId || !presentation.reviewerContextId || !presentationCorrelationId) return false;
  try {
    const result = await callServerToolChecked({
      name: "acknowledge_approval_presentation",
      arguments: {
        approvalId: approval.approvalId,
        workspaceId: approval.workspaceId ?? view.workspaceSessionId,
        reviewerContextId: presentation.reviewerContextId,
        uiGeneration,
        deliveryCorrelationId: presentation.deliveryCorrelationId,
        presentationCorrelationId,
      },
    });
    const projected = getStructuredContent<{ presentation?: PolicyApprovalView["presentation"] }>(result)?.presentation;
    if (!projected) return false;
    approval.presentation = projected;
    approval.presentationAcknowledgedGeneration = uiGeneration;
    approval.presentationError = undefined;
    host.scheduleRender();
    return true;
  } catch (error) {
    approval.presentationError = `Approval presentation could not be acknowledged: ${error instanceof Error ? error.message : String(error)}`;
    host.scheduleRender();
    return false;
  }
}

export function renderPolicyApproval(view: WorkSessionViewState, approval: PolicyApprovalView): HTMLElement {
  const item = element("div", { className: "approval-card" });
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
  // Report presentation after the component has mounted and generation/workspace identity is verified.
  // Use a microtask to ensure the DOM is attached before reporting.
  if (presentationState && ["delivery_pending", "presented", "acknowledged"].includes(presentationState)) {
    queueMicrotask(() => {
      // Verify the approval is still in the active view and the workspace matches.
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
  // P0: the persisted command is a redacted PREVIEW. A command could carry
  // important effects beyond the previewed prefix, so an incomplete preview
  // can never support an ordinary approval: the reviewer must explicitly
  // acknowledge the truncation first, every time.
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
  // Keep consequence descriptions adjacent to their controls so a broad grant
  // cannot be mistaken for an approve-once action.
  const optionRows = options.map((option) => {
    const row = element("div", { className: "approval-option" });
    const before = buttons.children.length;
    const button = makeButton(option);
    const help = buttons.lastElementChild;
    if (help) buttons.removeChild(help);
    row.append(button);
    if (help) row.append(help);
    void before;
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

export function renderPolicyGrants(view: WorkSessionViewState): HTMLElement {
  const section = element("section", { className: "policy-grants" });
  section.append(
    element("div", { className: "agent-activity-header", text: "Current permissions" }),
    element("div", {
      className: "policy-grants-description",
      text: "Durable grants remain active until revoked. Revoking one row revokes exactly that grant.",
    }),
  );

  if (!view.policyGrantsLoaded) {
    section.append(element("div", { className: "empty muted", text: "Checking current permissions…" }));
    return section;
  }
  if (view.policyGrantsError) {
    section.append(element("div", { className: "feedback-error", text: `Permissions could not be loaded: ${view.policyGrantsError}` }));
  }
  if (view.policyGrants.size === 0) {
    section.append(element("div", { className: "empty muted", text: "No active grants." }));
    return section;
  }

  // Group by scope so workspace-wide and per-session permissions are visibly
  // different classes of authority.
  const workspaceGrants = [...view.policyGrants.values()].filter((grant) => grant.scope === "workspace");
  const workSessionGrants = [...view.policyGrants.values()].filter((grant) => grant.scope === "work_session");
  for (const [label, grants] of [
    ["Workspace permissions", workspaceGrants],
    ["Work-session permissions", workSessionGrants],
  ] as const) {
    if (grants.length === 0) continue;
    section.append(element("div", { className: "policy-grants-group-header", text: label }));
    const list = element("div", { className: "policy-grant-list" });
    for (const grant of grants) {
      list.append(renderPolicyGrantRow(view, grant));
    }
    section.append(list);
  }
  return section;
}

function renderPolicyGrantRow(view: WorkSessionViewState, grant: PolicyGrantView): HTMLElement {
  const row = element("article", { className: "policy-grant-card" });
  const scopeLabel = grant.scope === "workspace" ? "Workspace" : "Work session";
  const expiry = grant.expiresAt ? ` · expires ${new Date(grant.expiresAt).toLocaleString()}` : "";
  row.append(
    element("div", { className: "approval-title", text: `${scopeLabel} permission` }),
    element("div", { className: "approval-meta", text: `${grant.approvalKey} · ${grant.scopeId}${expiry}` }),
    element("div", { className: "approval-detail", text: `Principal ${grant.principalId} · granted ${new Date(grant.createdAt).toLocaleString()}${grant.reviewerId ? ` by ${grant.reviewerId}` : ""}` }),
  );
  if (grant.error) row.append(element("div", { className: "feedback-error", text: grant.error }));
  const revoke = element("button", {
    className: "feedback-btn reject",
    type: "button",
    text: grant.uiState === "revoking" ? "Revoking…" : "Revoke this grant",
    disabled: !host.uiMutationsAllowed() || grant.uiState === "revoking",
  });
  revoke.addEventListener("click", () => { void revokePolicyGrant(view, grant); });
  row.append(revoke);
  return row;
}

/** Row-level revoke: exactly one grant id. Never touches siblings. */
async function revokePolicyGrant(view: WorkSessionViewState, grant: PolicyGrantView): Promise<void> {
  if (!host.getApp() || !host.uiMutationsAllowed()) return;
  grant.uiState = "revoking";
  grant.error = undefined;
  host.render();
  try {
    await callServerToolChecked({
      name: "revoke_policy_grant",
      arguments: {
        grantId: grant.id,
        clientMutationId: host.newClientMutationId(),
      },
    });
    view.policyGrants.delete(grant.id);
  } catch (error) {
    grant.uiState = "error";
    grant.error = error instanceof AmbiguousMutationError
      ? "Revocation outcome is unknown after a connection interruption. Refresh permissions before trying again."
      : `Revocation failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  host.render();
}

/**
 * Outcome text for a decision this client just committed. A direct-MCP
 * approval authorizes exactly one retry of the original tool call — it is
 * not proof the operation ran. A work-session approval wakes the waiter.
 */
export function describeDecisionOutcome(
  decided: PolicyApprovalView,
  decision: string,
): { approvalId: string; title?: string; outcome: ApprovalOutcome; detail: string } {
  const approvalId = decided.approvalId;
  const title = decided.title ?? decided.tool;
  const effect = decided.options?.find((option) => option.id === decision)?.effect;
  if (effect === "deny" || effect === "changes_requested") {
    return { approvalId, title, outcome: "denied", detail: `Denied — the operation will not run (${title ?? approvalId}).` };
  }
  if (decided.origin === "work_session") {
    return { approvalId, title, outcome: "approved_pending_retry", detail: `Approved — the waiting work-session operation resumes (${title}).` };
  }
  return { approvalId, title, outcome: "approved_pending_retry", detail: `Approved — retry the original tool call to run it (${title}). This is not proof the operation completed.` };
}

/** Map an authoritative terminal status to a displayable resolved outcome. */
export function describeTerminalOutcome(status: {
  approvalId: string;
  status: string;
  consumed?: boolean;
  title?: string;
}): { approvalId: string; title?: string; outcome: ApprovalOutcome; detail: string } | undefined {
  const label = status.title ?? status.approvalId;
  switch (status.status) {
    case "approved":
      return status.consumed
        ? { approvalId: status.approvalId, title: status.title, outcome: "authorization_consumed", detail: `Authorization consumed — the one-shot approval was used (${label}). Execution result not verified; only an execution receipt tied to the operation proves it ran.` }
        : { approvalId: status.approvalId, title: status.title, outcome: "approved_pending_retry", detail: `Approved — retry the original tool call to run it (${label}). This is not proof the operation completed.` };
    case "denied":
      return { approvalId: status.approvalId, title: status.title, outcome: "denied", detail: `Denied — the operation will not run (${label}).` };
    case "expired":
      return { approvalId: status.approvalId, title: status.title, outcome: "expired", detail: `Expired — the approval is no longer actionable (${label}).` };
    case "cancelled":
      return { approvalId: status.approvalId, title: status.title, outcome: "cancelled", detail: `Cancelled — the approval was withdrawn (${label}).` };
    default:
      return undefined;
  }
}

export async function submitPolicyApproval(
  view: WorkSessionViewState,
  approvalId: string,
  decision: string,
): Promise<void> {
  if (!host.getApp() || !host.uiMutationsAllowed()) return;
  const approval = view.policyApprovals.get(approvalId);
  if (!approval) return;
  const expectedWorkspaceId = view.workspaceSessionId ?? host.getActiveWorkspaceId();
  if (approval.workspaceId && expectedWorkspaceId && approval.workspaceId !== expectedWorkspaceId) return;
  if (!approval.options?.some((option) => option.id === decision)) return;
  // Duplicate clicks while a decision is in flight must not mint a second
  // attempt: the in-flight request keeps its idempotency key.
  if (approval.uiState === "submitting") return;
  if (approval.presentation && !(await acknowledgeApprovalPresentation(view, approval))) return;
  // One idempotency key per {approvalId, decision} pair: reuse the stored
  // key only when retrying the identical decision whose outcome is still
  // unknown. A changed decision mints a distinct key — the server rejects
  // a reused key with different request content as a conflict.
  const clientMutationId = approval?.clientMutationId !== undefined && approval.clientMutationDecision === decision
    ? approval.clientMutationId
    : host.newClientMutationId();
  if (approval) {
    approval.clientMutationId = clientMutationId;
    approval.clientMutationDecision = decision;
    approval.uiState = "submitting";
    approval.error = undefined;
  }
  host.render();
  try {
    await callServerToolChecked({
      name: "provide_policy_approval",
      arguments: { approvalId, decision, clientMutationId },
    });
    const decided = view.policyApprovals.get(approvalId);
    if (decided) {
      decided.uiState = "resolved";
      recordApprovalOutcome(view, describeDecisionOutcome(decided, decision));
    }
    view.policyApprovals.delete(approvalId);
    // The reviewer's committed decision is a local change: an authoritative
    // listing already in flight must not resurrect it (spec item 2).
    bumpApprovalGeneration(view.workspaceSessionId);
  } catch (err) {
    const latest = view.policyApprovals.get(approvalId);
    if (latest) {
      latest.uiState = err instanceof AmbiguousMutationError ? "outcome_unknown" : "error";
      latest.error = err instanceof AmbiguousMutationError
        ? "Approval outcome is unknown after a connection interruption. Refresh authoritative approval state before trying again."
        : "Failed to submit approval: " + (err instanceof Error ? err.message : String(err));
      // A rejected decision has a known outcome, so the next submit is a new
      // attempt with a fresh key. An unknown outcome keeps its key for a
      // safe identical retry.
      if (!(err instanceof AmbiguousMutationError)) {
        latest.clientMutationId = undefined;
        latest.clientMutationDecision = undefined;
      }
    }
  }
  host.render();
}

export async function reconcilePolicyApproval(view: WorkSessionViewState, approvalId: string): Promise<void> {
  if (!host.getApp() || !host.uiMutationsAllowed()) return;
  try {
    const result = await callServerToolChecked({
      name: "list_pending_approvals",
      arguments: { workspaceId: view.workspaceSessionId },
    });
    const pending = getStructuredContent<{ approvals?: PendingApprovalRecord[] }>(result)?.approvals ?? [];
    const current = pending.find((entry) => entry.approvalId === approvalId);
    if (!current) {
      // The card left the pending list: ask the authoritative status
      // endpoint what actually happened instead of inferring it. A known
      // terminal state is recorded and the card is closed; anything else
      // keeps the card as outcome_unknown so an unresolved action is never
      // silently discarded.
      let terminal: ReturnType<typeof describeTerminalOutcome> | undefined;
      let lookupFailed = false;
      try {
        const statusResult = await callServerToolChecked({
          name: "get_approval_status",
          arguments: { approvalId },
        });
        const status = getStructuredContent<{ approval?: {
          approvalId: string; found: boolean; status: string; consumed?: boolean;
        } }>(statusResult)?.approval;
        terminal = status?.found
          ? describeTerminalOutcome({ ...status, title: view.policyApprovals.get(approvalId)?.title })
          : undefined;
      } catch {
        lookupFailed = true;
      }
      if (terminal) {
        recordApprovalOutcome(view, terminal);
        view.policyApprovals.delete(approvalId);
        view.pendingApprovalCount = view.policyApprovals.size;
      } else {
        const kept = view.policyApprovals.get(approvalId);
        if (kept) {
          kept.uiState = "outcome_unknown";
          kept.error = lookupFailed
            ? "Approval status lookup failed. The decision outcome is unknown; refresh again before retrying."
            : "The approval left the pending list with no conclusive status. The decision outcome is unknown; refresh again before retrying.";
        }
      }
    } else {
      mergePendingApproval(view, current, view.workspaceSessionId);
      const refreshed = view.policyApprovals.get(approvalId);
      // An authoritative pending listing is a controlled transition out of
      // uncertainty: it proves the decision has not committed, so the card
      // returns to idle AND the uncertain attempt's key is released. The
      // next submit mints a fresh key bound to the then-chosen decision —
      // a retained key must never authorize a different decision.
      // Never clobbers a decision submit still in flight.
      if (refreshed && refreshed.uiState !== "submitting") {
        refreshed.uiState = "idle";
        refreshed.error = undefined;
        refreshed.clientMutationId = undefined;
        refreshed.clientMutationDecision = undefined;
      }
    }
  } catch (error) {
    const current = view.policyApprovals.get(approvalId);
    if (current) current.error = `Approval status refresh failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  host.render();
}

export function parseApprovalPresentation(value: unknown): PolicyApprovalView["presentation"] {
  if (!value || typeof value !== "object") return undefined;
  const obj = value as Record<string, unknown>;
  const states = ["pending", "delivery_pending", "presented", "acknowledged", "decision_committed", "expired", "presentation_unavailable"];
  if (typeof obj.state !== "string" || !states.includes(obj.state)) return undefined;
  return {
    state: obj.state as NonNullable<PolicyApprovalView["presentation"]>["state"],
    reviewerContextId: typeof obj.reviewerContextId === "string" ? obj.reviewerContextId : undefined,
    deliveryCorrelationId: typeof obj.deliveryCorrelationId === "string" ? obj.deliveryCorrelationId : undefined,
    deliveryRequestedAt: typeof obj.deliveryRequestedAt === "string" ? obj.deliveryRequestedAt : undefined,
    presentedAt: typeof obj.presentedAt === "string" ? obj.presentedAt : undefined,
    presentationCorrelationId: typeof obj.presentationCorrelationId === "string" ? obj.presentationCorrelationId : undefined,
    uiGeneration: typeof obj.uiGeneration === "string" ? obj.uiGeneration : undefined,
    acknowledgedAt: typeof obj.acknowledgedAt === "string" ? obj.acknowledgedAt : undefined,
    decisionCommittedAt: typeof obj.decisionCommittedAt === "string" ? obj.decisionCommittedAt : undefined,
    expiredAt: typeof obj.expiredAt === "string" ? obj.expiredAt : undefined,
    unavailableReason: typeof obj.unavailableReason === "string" ? obj.unavailableReason : undefined,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : undefined,
  };
}

export function parsePolicyApprovalOptions(value: unknown): PolicyApprovalView["options"] {
  if (!Array.isArray(value)) return undefined;
  const options = value.flatMap((entry): NonNullable<PolicyApprovalView["options"]> => {
    if (!entry || typeof entry !== "object") return [];
    const obj = entry as Record<string, unknown>;
    if (typeof obj.id !== "string" || typeof obj.label !== "string") return [];
    if (obj.effect !== "approve" && obj.effect !== "deny" && obj.effect !== "changes_requested") return [];
    return [{
      id: obj.id,
      label: obj.label,
      effect: obj.effect,
      scope: obj.scope === "once" || obj.scope === "work_session" || obj.scope === "workspace" ? obj.scope : undefined,
    }];
  });
  return options.length ? options : undefined;
}
