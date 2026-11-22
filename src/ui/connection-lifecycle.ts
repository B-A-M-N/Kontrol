/**
 * Connection lifecycle + top-level gated surfaces: connect/retry, reconnect,
 * the workspace approval center view, the recovery indicator, and the
 * workspace approval gate. Extracted verbatim from ui/workspace-app.tsx
 * (P1.4); app-level cells are reached through the shared host binding.
 */
import { approvalCenterId } from "./approval-center.js";
import { renderApprovalNotification } from "./approval-notification.js";
import { element } from "./ui-dom.js";
import { renderPolicyApproval, renderPolicyGrants } from "./review-feedback.js";
import { collectPendingHumanDecisions, renderDecisionCenterSummary } from "./features/decision-center/decision-center-view.js";
import { queueSessionRehydration } from "./session-hydration.js";
import { ensureSurface } from "./payload-mount.js";
import type { WorkSessionViewState } from "./session-view-types.js";

export interface LifecycleHost {
  getActiveWorkspaceId(): string | null;
  setApprovalRecoveryState(v: "healthy" | "recovering" | "degraded" | "forbidden" | "disconnected"): void;
  approvalRecoveryState(): "healthy" | "recovering" | "degraded" | "forbidden" | "disconnected";
  queueSessionRehydration(): void;
  scheduleRender(): void;
  selectWorkSession(workSessionId: string): void;
  replaceSurfaceChildren(...children: HTMLElement[]): void;
  maybeAppendAgentBar(): void;
  renderEmpty(message: string, tone: "muted" | "error"): void;
  getErrorMessage(): string | null;
  connectApp(): Promise<void>;
  applyHostContext(): void;
  getHostContext(): unknown;
  setHostContext(v: unknown): void;
  recreateApp(): Promise<void>;
  isConnected(): boolean;
  connectionState(): string;
  setConnectionState(v: string): void;
  getConnectionError(): string | null;
  setConnectionError(v: string | null): void;
  setConnected(v: boolean): void;
  bumpWorkspaceWatcherGeneration(): void;
  app(): unknown;
}

let host: LifecycleHost;

// Reconnect de-dup: overlapping transport failures collapse into one retry.
let reconnectPromise: Promise<void> | null = null;
let bootstrapPromise: Promise<void> | null = null;
let reconnectGeneration = 0;
const reconnectWaiters = new Set<() => void>();
// SDK callbacks are reattached to replacement App instances. A late callback
// from the obsolete instance must not disturb the replacement's connection.
let appInstanceGeneration = 0;
export function setLifecycleHost(next: LifecycleHost): void {
  host = next;
}

function recordHostConnectDuration(startedAt: number): void {
  if (typeof performance === "undefined" || typeof performance.measure !== "function") return;
  performance.clearMeasures("kontrol.host_connect_ms");
  performance.measure("kontrol.host_connect_ms", { start: startedAt, end: performance.now() });
}

/** Advance fencing when an App instance is replaced without a teardown. */
export function advanceAppInstanceGeneration(): number {
  appInstanceGeneration += 1;
  return appInstanceGeneration;
}

/** Cancel the current reconnect owner and wake any bounded retry backoff. */
export function cancelReconnect(): void {
  appInstanceGeneration += 1;
  reconnectGeneration += 1;
  for (const wake of reconnectWaiters) wake();
  reconnectWaiters.clear();
}

async function waitForRetry(delayMs: number, generation: number): Promise<void> {
  if (generation !== reconnectGeneration) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reconnectWaiters.delete(finish);
      resolve();
    };
    reconnectWaiters.add(finish);
    timer = setTimeout(finish, delayMs);
    if (generation !== reconnectGeneration) finish();
  });
}

function finishConnection(generation: number): boolean {
  if (generation !== reconnectGeneration || !host.app()) return false;
  const initialContext = host.getHostContext();
  if (initialContext) host.setHostContext(initialContext);
  host.applyHostContext();
  host.setConnected(true);
  host.setConnectionState("CONNECTED");
  host.setConnectionError(null);
  host.queueSessionRehydration();
  return true;
}

/**
 * Fence a callback to the App instance that installed it. Replacement and
 * teardown both advance the generation, so a stale SDK callback is ignored.
 */
export function bindAppInstanceCallback<Args extends unknown[], Result>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  const generation = appInstanceGeneration;
  return (...args) => {
    if (generation !== appInstanceGeneration) return undefined as Result;
    return callback(...args);
  };
}

/** Initial App startup gets one bounded retry and then shows a terminal error. */
export function connectBootstrapWithRetry(): Promise<void> {
  if (bootstrapPromise) return bootstrapPromise;
  bootstrapPromise = connectBootstrapOwner().finally(() => { bootstrapPromise = null; });
  return bootstrapPromise;
}

async function connectBootstrapOwner(): Promise<void> {
  const generation = reconnectGeneration;
  let lastError: unknown;
  for (let attempt = 0; attempt < 2 && generation === reconnectGeneration; attempt += 1) {
    if (!host.app()) break;
    host.setConnectionState(attempt === 0 ? "CONNECTING" : "RECONNECTING");
    host.scheduleRender();
    try {
      const connectStartedAt = performance.now();
      await host.connectApp();
      recordHostConnectDuration(connectStartedAt);
      if (finishConnection(generation)) return;
      break;
    } catch (error) {
      lastError = error;
      if (attempt === 0 && generation === reconnectGeneration && host.app()) {
        await waitForRetry(350, generation);
        if (generation !== reconnectGeneration || !host.app()) break;
        try {
          await host.recreateApp();
        } catch (recreateError) {
          lastError = recreateError;
        }
      }
    }
  }
  if (generation !== reconnectGeneration) return;
  const message = lastError instanceof Error ? lastError.message : String(lastError ?? "The MCP host connection is unavailable.");
  host.setConnected(false);
  host.setConnectionState("DISCONNECTED");
  host.setConnectionError(message);
  host.scheduleRender();
  throw lastError instanceof Error ? lastError : new Error(message);
}

export async function connectWithRetry(reason?: unknown): Promise<void> {
  const generation = reconnectGeneration;
  let retryDelayMs = 1_000;
  for (let attempt = 0; attempt < 8 && generation === reconnectGeneration && host.app() && !host.isConnected(); attempt += 1) {
    host.setConnectionState(retryDelayMs === 1_000 && !reason ? "CONNECTING" : "RECONNECTING");
    host.scheduleRender();
    try {
      const connectStartedAt = performance.now();
      await host.connectApp();
      recordHostConnectDuration(connectStartedAt);
      if (finishConnection(generation)) return;
      break;
    } catch (connectErrorValue) {
      if (generation !== reconnectGeneration || !host.app()) break;
      // A failed host transport may leave the SDK App instance permanently
      // bound to a closed message channel. Recreate the SDK object before the
      // next bounded attempt; the host supplies all durable UI state through
      // rehydration after the new handshake.
      try {
        await host.recreateApp();
      } catch (recreateError) {
        connectErrorValue = recreateError;
      }
      if (generation !== reconnectGeneration || !host.app()) break;
      host.setConnectionState("RECONNECTING");
      host.setConnectionError(connectErrorValue instanceof Error
        ? connectErrorValue.message
        : String(connectErrorValue));
      host.scheduleRender();
      const jitter = Math.floor(Math.random() * Math.min(500, retryDelayMs / 2));
      await waitForRetry(retryDelayMs + jitter, generation);
      retryDelayMs = Math.min(30_000, retryDelayMs * 2);
      reason = undefined;
    }
  }
  if (generation === reconnectGeneration && !host.isConnected()) {
    host.setConnected(false);
    host.setConnectionState("DISCONNECTED");
    host.setConnectionError("The host connection is still unavailable. Reconnect the host and try again.");
    host.scheduleRender();
  }
  throw new Error("The MCP host connection is unavailable.");
}


export async function reconnectApp(reason: unknown): Promise<void> {
  if (bootstrapPromise) return bootstrapPromise;
  if (reconnectPromise) return reconnectPromise;
  reconnectPromise = (async () => {
    if (!host.app()) throw new Error("The MCP host connection is unavailable.");
    host.setConnected(false);
    host.bumpWorkspaceWatcherGeneration();
    // A transport can report closed while the SDK App still retains its
    // transport reference. Calling connect() on that instance is rejected
    // with "App is already connected" even though the host channel is dead.
    // Replace it before the first reconnect attempt instead of surfacing that
    // avoidable failure and only then creating a fresh instance.
    await host.recreateApp();
    if (!host.app()) throw new Error("The MCP host connection is unavailable.");
    await connectWithRetry(reason);
  })().finally(() => {
    reconnectPromise = null;
  });
  return reconnectPromise;
}

export function renderApprovalCenterView(view: WorkSessionViewState): void {
  // P0.5: only the active workspace's approval center can render. A center
  // selected under another workspace falls back to the gated empty surface
  // instead of leaking that workspace's direct approvals.
  if (view.workSessionId !== approvalCenterId(host.getActiveWorkspaceId())) {
    if (renderWorkspaceApprovalGate()) return;
    host.renderEmpty(host.getErrorMessage() ?? "Waiting for a tool result.", host.getErrorMessage() ? "error" : "muted");
    return;
  }
  ensureSurface("approval-center");
  const main = element("main", { className: "shell" });
  const section = element("section", { className: "tool-card agent" });
  section.append(
    element("div", { className: "tool-title", text: "Workspace approvals" }),
    element("div", { className: "tool-label", text: `${view.policyApprovals.size} pending approval operation(s)` }),
  );
  // First-class unified Human Decisions inbox: surface pending work-session
  // reviews and open agent questions alongside policy approvals while keeping
  // each backend authority distinct.
  const otherDecisions = collectPendingHumanDecisions(host.getActiveWorkspaceId())
    .filter((decision) => decision.kind !== "policy_approval");
  const decisionPanel = renderDecisionCenterSummary(otherDecisions, {
    onSelectSession: (workSessionId) => host.selectWorkSession(workSessionId),
  });
  if (decisionPanel) section.append(decisionPanel);
  if (view.policyApprovals.size === 0) {
    section.append(element("div", { className: "empty muted", text: "No pending approvals." }));
    // C.7: an unhealthy recovery state means the empty state may be a failed
    // authorization/recovery, not a quiet workspace — surface it explicitly.
    if (host.approvalRecoveryState() !== "healthy") section.append(renderApprovalRecoveryIndicator());
  } else {
    const list = element("div", { className: "approval-list" });
    for (const approval of view.policyApprovals.values()) list.append(renderPolicyApproval(view, approval));
    section.append(list);
    if (host.approvalRecoveryState() !== "healthy") section.append(renderApprovalRecoveryIndicator());
  }
  section.append(renderPolicyGrants(view));
  main.append(section);
  host.replaceSurfaceChildren(main);
  host.maybeAppendAgentBar();
}

/** P1: explicit approval-recovery health indicator with a manual retry. */
export function renderApprovalRecoveryIndicator(): HTMLElement {
  const state = host.approvalRecoveryState();
  const indicator = element("div", { className: "session-notice warning", role: "status" });
  const message = state === "recovering"
    ? "Recovering pending approvals..."
    : state === "forbidden"
      ? "Reviewer authorization failed: approval recovery is unavailable."
      : state === "disconnected"
        ? "Approval recovery unavailable: the host connection is down."
        : "Approval recovery unavailable: pending approvals may be stale.";
  indicator.append(element("span", { text: message }));
  const retry = element("button", {
    className: "notice-action",
    type: "button",
    text: state === "recovering" ? "Recovering..." : "Retry",
    disabled: state === "recovering",
  });
  retry.addEventListener("click", () => {
    host.setApprovalRecoveryState("recovering");
    host.queueSessionRehydration();
    host.scheduleRender();
  });
  indicator.append(retry);
  return indicator;
}

/**
 * P0.3: the shared shell-location "Needs approval" gate. It renders the
 * single approval-notification control (approval-notification.ts) into a
 * standalone gated surface and reports whether it did. Returns true when
 * the banner was rendered into a standalone gated surface.
 */
export function renderWorkspaceApprovalGate(): boolean {
  const gate = renderApprovalNotification({
    activeWorkspaceId: host.getActiveWorkspaceId(),
    visibleApprovalCount: 0,
    onOpen: (centerWorkSessionId) => host.selectWorkSession(centerWorkSessionId),
  });
  if (!gate) return false;
  const main = element("main", { className: "shell" });
  main.append(gate);
  host.replaceSurfaceChildren(main);
  host.maybeAppendAgentBar();
  return true;
}
