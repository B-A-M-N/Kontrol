/**
 * Shared qualification lifecycle operations: cleanup, inspect, resume, cancel,
 * and actionable browser-blocker classification (K-004).
 */
import type { Client } from "@modelcontextprotocol/client";
import { openDatabase } from "../../db/client.js";
import {
  inspectQualificationAttempt,
  QualificationProgressReporter,
  type QualificationAttemptInspection,
} from "../qualification-progress.js";
import { connectReviewerMcp, flagValue, loadQualificationConfig, sleep } from "./context.js";
import { createQualificationRunBudget, resolveQualificationDeadlinePolicy, type QualificationRunBudget } from "./deadline-policy.js";

export const TERMINAL_QUALIFICATION_SESSION_STATUSES = new Set([
  "completed",
  "approved",
  "rejected",
  "cancelled",
  "failed",
  "failed_protocol",
]);

export type ActionableBrowserBlockerCategory =
  | "retryable_transient"
  | "user_action_required"
  | "foreign_draft_conflict"
  | "kontrol_draft_preserved"
  | "uncertain_submission"
  | "permanent_protocol_failure";

export interface ActionableBrowserBlocker {
  category: ActionableBrowserBlockerCategory;
  shouldAbortWait: boolean;
  recoveryAction: string;
}

/**
 * Classify a browser turn state + errorCode immediately (K-004) so qualification
 * CLI commands never spin for 10 minutes on an already-diagnosed browser blocker.
 */
export function classifyBrowserTurnBlocker(turn: {
  id?: string;
  state?: string;
  errorCode?: string | null;
  deliveryPhase?: string | null;
  draftPresent?: number | boolean | null;
  observedDraftKind?: string | null;
  observedDraftSha256?: string | null;
  observedDraftAttemptId?: string | null;
  observedDraftOwnerState?: string | null;
}): ActionableBrowserBlocker | undefined {
  const id = turn.id ?? "unknown";
  const code = (turn.errorCode ?? "").trim();
  const observedSha = turn.observedDraftSha256?.trim();
  const ownerState = turn.observedDraftOwnerState?.trim();
  const ownerAttempt = turn.observedDraftAttemptId?.trim();
  if (turn.state === "blocked_auth") {
    return {
      category: "user_action_required",
      shouldAbortWait: true,
      recoveryAction: code === "connector_authorization_required"
        ? `External host connector authorization required on turn ${id}. Approve the connector prompt in Chrome, then run 'kontrol qualify resume <workSessionId>'.`
        : `Browser turn ${id} is blocked on provider authentication (${code || "auth"}). Sign in via Chrome and run complete_reviewer_browser_auth.`,
    };
  }
  if (turn.state === "uncertain") {
    return {
      category: "uncertain_submission",
      shouldAbortWait: true,
      recoveryAction: `Browser turn ${id} entered uncertain state (${code || "uncertain"}). Inspect the bound conversation before retrying; run 'kontrol qualify inspect <workSessionId>'.`,
    };
  }
  if (turn.state === "blocked_browser") {
    if (["navigation_unconfirmed", "browser_transport_failed", "browser_disconnected"].includes(code)) {
      return {
        category: "retryable_transient",
        shouldAbortWait: false,
        recoveryAction: `Transient browser transport failure (${code}) on turn ${id}; outbox backoff retry is scheduled.`,
      };
    }
    if (code === "foreign_draft_present") {
      return {
        category: "foreign_draft_conflict",
        shouldAbortWait: true,
        recoveryAction: `Foreign human-authored draft detected in composer on turn ${id}${observedSha ? ` (sha=${observedSha.slice(0, 12)})` : ""}. Kontrol preserved it without overwriting; clear or finish the draft in Chrome, then run 'kontrol qualify resolve-draft <workSessionId> --attempt ${id}${observedSha ? ` --draft-sha256 ${observedSha}` : ""} --action confirmed_draft_removed --evidence "<inspection note>" --resume'.`,
      };
    }
    if (code === "other_kontrol_draft_present" || code === "profile_draft_conflict_suspended") {
      return {
        category: "kontrol_draft_preserved",
        shouldAbortWait: true,
        recoveryAction: `Conflicting Kontrol draft from another attempt detected on turn ${id} (ownerAttempt=${ownerAttempt ?? "unknown"}, ownerState=${ownerState ?? "unknown"}${observedSha ? `, observedSha=${observedSha.slice(0, 12)}` : ""}). Inspect/clear the conflicting draft in Chrome, then run 'kontrol qualify resolve-draft <workSessionId> --attempt ${id}${observedSha ? ` --draft-sha256 ${observedSha}` : ""} --action confirmed_draft_removed --evidence "<inspection note>" --resume'.`,
      };
    }
    if (code === "kontrol_draft_present" || code === "composer_not_empty" || Boolean(turn.draftPresent) || turn.deliveryPhase === "draft_prepared") {
      return {
        category: "kontrol_draft_preserved",
        shouldAbortWait: true,
        recoveryAction: `Browser turn ${id} has a stranded prepared Kontrol draft (${code || "draft_prepared"}${observedSha ? `, sha=${observedSha.slice(0, 12)}` : ""}). Inspect the Chrome tab and run 'kontrol qualify resolve-draft <workSessionId> --attempt ${id}${observedSha ? ` --draft-sha256 ${observedSha}` : ""} --action confirmed_draft_removed --evidence "<inspection note>" --resume' (or cancel with 'kontrol qualify cancel <workSessionId>').`,
      };
    }
    if (code === "webui_tool_surface_unavailable") {
      return {
        category: "user_action_required",
        shouldAbortWait: true,
        recoveryAction: `WebUI tool catalog is unavailable/incompatible on turn ${id}. Refresh the ChatGPT/WebUI MCP connector tool list and resume.`,
      };
    }
    return {
      category: "permanent_protocol_failure",
      shouldAbortWait: true,
      recoveryAction: `Browser turn ${id} failed permanently (${code || "blocked_browser"}). Inspect Chrome CDP state and start a fresh run or cancel with 'kontrol qualify cancel <workSessionId>'.`,
    };
  }
  if (turn.state === "failed") {
    return {
      category: "permanent_protocol_failure",
      shouldAbortWait: true,
      recoveryAction: `Browser turn ${id} terminated with state=failed (${code || "failed"}).`,
    };
  }
  return undefined;
}

/**
 * Q-005: Detect recoverable browser/auth/draft/uncertain blockers so workflow
 * `finally` blocks preserve the resumable fixture session instead of destroying
 * it behind the operator's back.
 */
export function isRecoverableQualificationBlockerError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (!msg) return false;
  return (
    msg.includes("WebUI qualification blocked [")
    || msg.includes("Persistent review loop blocked [")
    || /\b(user_action_required|foreign_draft_conflict|kontrol_draft_preserved|uncertain_submission|blocked_auth|uncertain)\b/i.test(msg)
  );
}

export async function cleanupQualificationWorkSession(input: {
  client: Pick<Client, "callTool">;
  stateDir: string;
  workSessionId: string | undefined;
  label: string;
  timeoutMs?: number;
  budget?: QualificationRunBudget;
}): Promise<void> {
  const { client, stateDir, workSessionId, label } = input;
  if (!workSessionId) return;
  input.budget?.assertNotExpired("cleanup");
  const timeoutMs = input.budget?.reserveCleanupMs() ?? input.timeoutMs ?? 30_000;
  const checkReleased = (): { terminal: boolean; leaseGone: boolean; status?: string } => {
    const db = openDatabase(stateDir);
    try {
      const ws = db.sqlite
        .prepare("select status from work_sessions where id = ? limit 1")
        .get(workSessionId) as { status?: string } | undefined;
      const lease = db.sqlite
        .prepare("select workspace_session_id from workspace_leases where work_session_id = ? limit 1")
        .get(workSessionId) as { workspace_session_id?: string } | undefined;
      const terminal = !ws?.status || TERMINAL_QUALIFICATION_SESSION_STATUSES.has(ws.status);
      return { terminal, leaseGone: !lease, status: ws?.status };
    } finally {
      db.close();
    }
  };

  const initial = checkReleased();
  if (initial.terminal && initial.leaseGone) return;

  await client.callTool({
    name: "cancel_work_session",
    arguments: {
      sessionId: workSessionId,
      reason: `${label} cleanup`,
      clientMutationId: `qualify-${label}-cleanup:${workSessionId}`,
    },
  }).catch(() => undefined);

  const deadline = Date.now() + timeoutMs;
  let last = checkReleased();
  while (Date.now() < deadline) {
    if (last.terminal && last.leaseGone) return;
    await sleep(500);
    last = checkReleased();
  }
  throw new Error(
    `Qualification cleanup failed for work session ${workSessionId} (${label}): terminal=${last.terminal} (status=${String(last.status ?? "missing")}), leaseGone=${last.leaseGone}`,
  );
}

export function runQualifyInspect(
  queryId: string,
  env: NodeJS.ProcessEnv = process.env,
): QualificationAttemptInspection {
  const config = loadQualificationConfig(env);
  return inspectQualificationAttempt(config.stateDir, queryId);
}

export async function runQualifyResume(
  workSessionId: string,
  args: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Promise<QualificationAttemptInspection> {
  const config = loadQualificationConfig(env);
  const budget = createQualificationRunBudget(resolveQualificationDeadlinePolicy(args));
  const timeoutMs = Number(flagValue(args, "--timeout-ms") ?? 300_000);
  const progress = new QualificationProgressReporter({ json: args.includes("--json") });
  const initial = inspectQualificationAttempt(config.stateDir, workSessionId);
  if (!initial.found) {
    throw new Error(initial.recommendedAction);
  }
  if (initial.hasUncertainBrowserTurn) {
    progress.emit("blocked", "blocked", initial.recommendedAction, {
      workSessionId: initial.workSession?.id,
      ...(initial.route ? { routeId: initial.route.id } : {}),
    });
    throw new Error(initial.recommendedAction);
  }
  const deadline = Date.now() + timeoutMs;
  let current = initial;
  while (Date.now() < deadline) {
    current = inspectQualificationAttempt(config.stateDir, workSessionId);
    const ids = {
      ...(current.workSession ? { workSessionId: current.workSession.id, workspaceId: current.workSession.workspaceSessionId } : {}),
      ...(current.route ? { routeId: current.route.id, provider: current.route.webuiProvider, settlementMode: current.route.settlementMode } : {}),
      ...(current.browserTurns.length > 0 ? { deliveryId: current.browserTurns[current.browserTurns.length - 1]!.id } : {}),
    };
    if (current.derivedPhase === "completed") {
      progress.emit("completed", "ok", current.recommendedAction, ids);
      return current;
    }
    if (current.derivedPhase === "failed" || current.derivedPhase === "blocked") {
      progress.emit(current.derivedPhase, current.derivedPhase === "blocked" ? "blocked" : "failed", current.recommendedAction, ids);
      return current;
    }
    progress.emit(
      current.derivedPhase,
      "waiting",
      `${current.recommendedAction} (submissions=${current.submissions.length}, settlements=${current.settlementCommits.length})`,
      ids,
    );
    await sleep(2_000);
  }
  progress.emit("failed", "failed", `Timed out resuming qualification observation for ${workSessionId} after ${timeoutMs}ms`, {
    workSessionId: current.workSession?.id,
  });
  return current;
}

export async function runQualifyResolveDraft(
  queryId: string,
  args: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  recovered: Record<string, unknown>;
  resumed?: QualificationAttemptInspection;
}> {
  const budget = createQualificationRunBudget(resolveQualificationDeadlinePolicy(args));
  const initial = runQualifyInspect(queryId, env);
  if (!initial.found) throw new Error(initial.recommendedAction);
  const blockedTurn = [...initial.browserTurns].reverse().find((t) => t.state === "blocked_browser");
  const attemptId = flagValue(args, "--attempt") ?? blockedTurn?.id;
  const threadId = flagValue(args, "--thread") ?? blockedTurn?.reviewThreadId;
  const observedDraftSha256 = flagValue(args, "--draft-sha256") ?? blockedTurn?.observedDraftSha256;
  const recoveryAction = (flagValue(args, "--action") ?? "confirmed_draft_removed") as
    | "confirmed_draft_removed"
    | "confirmed_current_draft_retained";
  const inspectionEvidence = flagValue(args, "--evidence") ?? "";
  if (!attemptId || !threadId) {
    throw new Error(`No blocked browser draft attempt with reviewThreadId found for ${queryId}.`);
  }
  if (inspectionEvidence.trim().length < 12) {
    throw new Error("--evidence '<concise inspection note (>=12 chars)>' is required for authorized draft recovery.");
  }
  const { client } = await connectReviewerMcp(budget);
  let recovered: Record<string, unknown>;
  try {
    const res = await client.callTool({
      name: "resolve_prepared_reviewer_browser_draft",
      arguments: {
        attemptId,
        threadId,
        ...(observedDraftSha256 ? { observedDraftSha256 } : {}),
        recoveryAction,
        inspectionEvidence: inspectionEvidence.trim(),
      },
    });
    if ((res as { isError?: boolean }).isError) {
      const text = ((res as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join(" ");
      throw new Error(text || "resolve_prepared_reviewer_browser_draft failed.");
    }
    recovered = ((res as { structuredContent?: Record<string, unknown> }).structuredContent ?? res) as Record<string, unknown>;
  } finally {
    await client.close().catch(() => undefined);
  }
  if (args.includes("--resume")) {
    const resumed = await runQualifyResume(queryId, args, env);
    return { recovered, resumed };
  }
  return { recovered };
}

export async function runQualifyCancel(
  workSessionId: string,
  args: string[] = [],
): Promise<{ workSessionId: string; cancelled: boolean; inspection: QualificationAttemptInspection }> {
  const budget = createQualificationRunBudget(resolveQualificationDeadlinePolicy(args));
  const { client, config } = await connectReviewerMcp(budget);
  try {
    await cleanupQualificationWorkSession({
      client,
      budget,
      stateDir: config.stateDir,
      workSessionId,
      label: "qualify-cancel",
    });
    return {
      workSessionId,
      cancelled: true,
      inspection: inspectQualificationAttempt(config.stateDir, workSessionId),
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}
