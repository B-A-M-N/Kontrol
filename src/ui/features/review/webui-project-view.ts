/**
 * Operator WebUI Project diagnostics & setup presentation model (P1.8).
 *
 * Pure view-model builder for the Workspace App operator panel. Never exposed
 * to automated WebUI reviewers.
 */
import type { WebUiProjectBinding, WebUiProjectSetupStatus } from "../../../webui-projects/types.js";

export interface WebUiProjectDiagnosticsInput {
  localProjectId?: string;
  localProjectName?: string;
  binding?: WebUiProjectBinding;
  browserProfileId?: string;
  browserAuthState?: string;
  browserAuthRevision?: number;
  toolSurfaceAssurance?: "qualified" | "discovered_current" | "incompatible" | "unknown";
  conversationMode?: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation";
  activeDeliveryId?: string;
  activeDeliveryState?: string;
  activeConversationUrl?: string;
  activeConversationKey?: string;
}

export interface WebUiProjectDiagnosticsView {
  setupStatus: WebUiProjectSetupStatus;
  summary: string;
  fields: {
    localProject: string;
    webuiProjectTitle: string;
    bindingIdRevision: string;
    bindingStatus: string;
    browserProfile: string;
    browserAuth: string;
    memoryMode: string;
    contextIsolationAssurance: string;
    sharingStatus: string;
    contextPolicyVersion: string;
    toolSurfaceAssurance: string;
    conversationMode: string;
    currentDelivery: string;
  };
  availableActions: Array<
    | "create_project"
    | "attach_existing"
    | "sync_managed_context"
    | "refresh_reverify"
    | "reconcile_uncertain"
    | "detach_rebind"
  >;
}

export function buildWebUiProjectDiagnosticsView(
  input: WebUiProjectDiagnosticsInput,
): WebUiProjectDiagnosticsView {
  const b = input.binding;
  let setupStatus: WebUiProjectSetupStatus;
  let summary: string;

  if (!input.browserProfileId) {
    setupStatus = "browser_profile_required";
    summary = "No reviewer Chrome profile is configured; create a profile or set KONTROL_WEBUI_BROWSER_PROFILE_ID.";
  } else if (input.browserAuthState !== "authenticated") {
    setupStatus = "browser_auth_required";
    summary = `Reviewer Chrome profile "${input.browserProfileId}" requires manual ChatGPT authentication (authState=${input.browserAuthState ?? "unknown"}).`;
  } else if (!b || b.status === "unbound" || b.status === "detached" || b.status === "superseded") {
    setupStatus = "webui_project_unbound";
    summary = "No active WebUI Project binding for this local project; create or attach a ChatGPT Project.";
  } else if (b.status === "provisioning" || b.status === "verification_pending") {
    setupStatus = "webui_project_provisioning";
    summary = `WebUI Project binding ${b.id} is currently ${b.status}.`;
  } else if (b.status === "uncertain") {
    setupStatus = "webui_project_uncertain";
    summary = b.lastError ?? `WebUI Project binding ${b.id} is uncertain; reconcile remote state before creating another project.`;
  } else if (
    b.status === "stale"
    || b.status === "stale_local_project"
    || (input.browserAuthRevision !== undefined && b.verifiedAuthRevision !== input.browserAuthRevision)
  ) {
    setupStatus = "webui_project_stale";
    summary = b.lastError ?? "WebUI Project binding is stale or auth revision changed; refresh/reverify required.";
  } else if (b.status === "unavailable" || b.status === "failed") {
    setupStatus = "webui_project_unavailable";
    summary = b.lastError ?? `WebUI Project binding ${b.id} is ${b.status}.`;
  } else if (
    (b.memoryMode !== "project_only" && b.memoryMode !== "memory_disabled")
    || b.contextIsolationAssurance !== "verified"
  ) {
    setupStatus = "webui_project_memory_not_isolated";
    summary = `WebUI Project memory mode is "${b.memoryMode}" (${b.contextIsolationAssurance}); verified project_only isolation is required.`;
  } else if (b.sharingStatus !== "private") {
    setupStatus = "webui_project_unavailable";
    summary = `WebUI Project sharing status is "${b.sharingStatus}"; automatic WebUI supervision requires a positively verified private Project.`;
  } else if (b.accountIdentityAssurance !== "verified") {
    setupStatus = "webui_project_stale";
    summary = "WebUI Project account identity is not positively verified; refresh/reverify in the authenticated browser profile.";
  } else if (
    input.toolSurfaceAssurance
    && input.toolSurfaceAssurance !== "qualified"
    && input.toolSurfaceAssurance !== "discovered_current"
  ) {
    setupStatus = "webui_project_unavailable";
    summary = `WebUI MCP tool surface is "${input.toolSurfaceAssurance}"; automatic supervision requires a current WebUI reviewer catalog discovery or qualified handshake.`;
  } else {
    setupStatus = "webui_project_ready";
    summary = `WebUI Project "${b.webuiProjectTitle ?? b.webuiProjectKey ?? b.id}" is verified and ready.`;
  }

  const availableActions: WebUiProjectDiagnosticsView["availableActions"] = [];
  if (setupStatus === "webui_project_unbound" || setupStatus === "webui_project_unavailable") {
    availableActions.push("create_project", "attach_existing");
  }
  if (setupStatus === "webui_project_uncertain" || setupStatus === "webui_project_provisioning") {
    availableActions.push("reconcile_uncertain");
  }
  if (b && !["detached", "superseded"].includes(b.status)) {
    availableActions.push("sync_managed_context", "refresh_reverify", "detach_rebind");
  }

  return {
    setupStatus,
    summary,
    fields: {
      localProject: input.localProjectName ?? input.localProjectId ?? "unresolved",
      webuiProjectTitle: b?.webuiProjectTitle ?? b?.suggestedTitle ?? "(unbound)",
      bindingIdRevision: b ? `${b.id} (rev ${b.revision})` : "(none)",
      bindingStatus: b?.status ?? "unbound",
      browserProfile: input.browserProfileId ?? "(unconfigured)",
      browserAuth: `${input.browserAuthState ?? "unknown"} (rev ${input.browserAuthRevision ?? 0})`,
      memoryMode: b?.memoryMode ?? "unknown",
      contextIsolationAssurance: b?.contextIsolationAssurance ?? "unverified",
      sharingStatus: b?.sharingStatus ?? "unknown",
      contextPolicyVersion: b ? `v${b.contextPolicyVersion} (${b.contextPolicySha256.slice(0, 12)})` : "(none)",
      toolSurfaceAssurance: input.toolSurfaceAssurance ?? "unknown",
      conversationMode: input.conversationMode ?? "isolated_review",
      currentDelivery: input.activeDeliveryId
        ? `${input.activeDeliveryId} (${input.activeDeliveryState ?? "active"})`
        : "(idle)",
    },
    availableActions,
  };
}

export type WebUiProjectAction = WebUiProjectDiagnosticsView["availableActions"][number];

const ACTION_LABELS: Record<WebUiProjectAction, string> = {
  create_project: "Create WebUI Project",
  attach_existing: "Attach Existing Project",
  sync_managed_context: "Sync Managed Context",
  refresh_reverify: "Refresh / Reverify",
  reconcile_uncertain: "Reconcile Uncertain",
  detach_rebind: "Detach Binding",
};

/**
 * Normalize a tool summary / structuredContent payload from any WebUI Project
 * admin tool into `WebUiProjectDiagnosticsInput`.
 */
export function diagnosticsFromWebUiProjectSummary(
  summary: Record<string, unknown>,
): WebUiProjectDiagnosticsInput {
  const bindings = Array.isArray(summary.bindings) ? summary.bindings as WebUiProjectBinding[] : undefined;
  const binding = (summary.binding as WebUiProjectBinding | undefined)
    ?? bindings?.find((item) => item.status === "active")
    ?? bindings?.[0];
  return {
    localProjectId: typeof summary.workspaceProjectId === "string"
      ? summary.workspaceProjectId
      : binding?.workspaceProjectId,
    localProjectName: typeof summary.localProjectName === "string" ? summary.localProjectName : undefined,
    binding,
    browserProfileId: typeof summary.browserProfileId === "string"
      ? summary.browserProfileId
      : binding?.browserProfileId,
    browserAuthState: typeof summary.browserAuthState === "string" ? summary.browserAuthState : "authenticated",
    browserAuthRevision: typeof summary.browserAuthRevision === "number"
      ? summary.browserAuthRevision
      : binding?.verifiedAuthRevision,
    toolSurfaceAssurance: summary.toolSurfaceAssurance === "qualified"
      || summary.toolSurfaceAssurance === "discovered_current"
      || summary.toolSurfaceAssurance === "incompatible"
      || summary.toolSurfaceAssurance === "unknown"
      ? summary.toolSurfaceAssurance
      : undefined,
    conversationMode: summary.conversationMode === "pinned_conversation"
      ? "pinned_conversation"
      : summary.conversationMode === "persistent_project_thread"
        ? "persistent_project_thread"
        : summary.conversationMode === "persistent_session_thread"
          ? "persistent_session_thread"
          : "isolated_review",
    activeDeliveryId: typeof summary.activeDeliveryId === "string" ? summary.activeDeliveryId : undefined,
    activeDeliveryState: typeof summary.activeDeliveryState === "string" ? summary.activeDeliveryState : undefined,
    activeConversationUrl: typeof summary.activeConversationUrl === "string" ? summary.activeConversationUrl : undefined,
    activeConversationKey: typeof summary.activeConversationKey === "string" ? summary.activeConversationKey : undefined,
  };
}

/**
 * Imperative DOM renderer for the Workspace App shell (mirrors
 * `renderIngressManagementPanel`), using the exact same
 * `buildWebUiProjectDiagnosticsView` model as `WebUiProjectPanel.tsx`.
 * Requires explicit two-step confirmation before invoking `detach_rebind`.
 */
export function renderWebUiProjectPanelElement(
  diagnostics: WebUiProjectDiagnosticsInput,
  handlers: {
    onAction?: (action: WebUiProjectAction) => void;
    busy?: boolean;
  },
  errorMessage?: string | null,
): HTMLElement {
  const view = buildWebUiProjectDiagnosticsView(diagnostics);
  const main = document.createElement("main");
  main.className = "shell";
  const section = document.createElement("section");
  section.setAttribute("data-testid", "webui-project-panel");
  section.setAttribute("aria-label", "WebUI Project Supervision");

  const header = document.createElement("header");
  const title = document.createElement("strong");
  title.textContent = "WebUI Project";
  const status = document.createElement("span");
  status.setAttribute("data-testid", "webui-project-setup-status");
  status.textContent = view.setupStatus;
  header.append(title, document.createTextNode(" "), status);

  const summaryP = document.createElement("p");
  summaryP.textContent = view.summary;
  section.append(header, summaryP);

  if (errorMessage) {
    const errP = document.createElement("p");
    errP.setAttribute("data-testid", "webui-project-error");
    errP.textContent = errorMessage;
    section.append(errP);
  }

  const dl = document.createElement("dl");
  const rows: Array<[string, string]> = [
    ["Local Project", view.fields.localProject],
    ["WebUI Project", view.fields.webuiProjectTitle],
    ["Binding", `${view.fields.bindingIdRevision} (${view.fields.bindingStatus})`],
    ["Browser Profile", `${view.fields.browserProfile} · ${view.fields.browserAuth}`],
    ["Isolation / Sharing", `${view.fields.memoryMode} (${view.fields.contextIsolationAssurance}) · ${view.fields.sharingStatus}`],
    ["Account Identity", diagnostics.binding?.accountIdentityAssurance ?? "unverified"],
    ["Managed Context", view.fields.contextPolicyVersion],
    ["Tool Surface", view.fields.toolSurfaceAssurance],
    ["Mode / Delivery", `${view.fields.conversationMode} · ${view.fields.currentDelivery}`],
  ];
  for (const [label, value] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    dl.append(dt, dd);
  }
  section.append(dl);

  // Human-only direct navigation links to the exact WebUI Project and active
  // persistent review conversation when canonical HTTPS URLs exist.
  const projectUrl = diagnostics.binding?.webuiProjectUrl;
  const threadUrl = diagnostics.activeConversationUrl;
  if ((projectUrl && /^https:\/\//i.test(projectUrl)) || (threadUrl && /^https:\/\//i.test(threadUrl))) {
    const navDiv = document.createElement("div");
    navDiv.className = "webui-project-nav";
    if (projectUrl && /^https:\/\//i.test(projectUrl)) {
      const a = document.createElement("a");
      a.href = projectUrl;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.setAttribute("data-testid", "webui-project-open-project");
      a.textContent = "Open WebUI Project";
      navDiv.append(a);
    }
    if (threadUrl && /^https:\/\//i.test(threadUrl)) {
      const a = document.createElement("a");
      a.href = threadUrl;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.setAttribute("data-testid", "webui-project-open-thread");
      a.textContent = "Open active review thread";
      navDiv.append(a);
    }
    section.append(navDiv);
  }

  if (handlers.onAction && view.availableActions.length > 0) {
    const actionsDiv = document.createElement("div");
    let detachArmed = false;
    for (const action of view.availableActions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.disabled = Boolean(handlers.busy);
      btn.setAttribute("data-testid", `webui-project-action-${action}`);
      btn.textContent = ACTION_LABELS[action] ?? action;
      btn.addEventListener("click", () => {
        if (action === "detach_rebind" && !detachArmed) {
          detachArmed = true;
          btn.setAttribute("data-detach-armed", "true");
          btn.textContent = "Confirm Detach Binding";
          return;
        }
        handlers.onAction?.(action);
      });
      actionsDiv.append(btn);
    }
    section.append(actionsDiv);
  }

  main.append(section);
  return main;
}
